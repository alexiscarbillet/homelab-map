import { feature, mesh } from "topojson-client";
import { findRegion, outlineOf, ringsOf } from "./geometry.js";
import { otherTraveler, whyRefused } from "./permissions.js";
import "./styles.css";

const colors = {
  user1: "#4ca9e8",
  user2: "#a98bff",
  both: "#f276a9",
  unvisited: "#344955",
  ocean: "#112c3b",
  selected: "#f4d18a",
};

const ui = {
  globe: document.querySelector("#globe"),
  count: document.querySelector("#layer-count"),
  search: document.querySelector("#place-search"),
  results: document.querySelector("#search-results"),
  placePanel: document.querySelector("#place-panel"),
  statsUser: document.querySelector("#continent-traveler"),
  continentStats: document.querySelector("#continent-stats"),
  status: document.querySelector("#app-status"),
  addForm: document.querySelector("#add-form"),
  addCountry: document.querySelector("#add-country"),
  addRegion: document.querySelector("#add-region"),
  addHint: document.querySelector("#add-hint"),
  visitedList: document.querySelector("#visited-list"),
  tooltip: document.querySelector("#globe-tooltip"),
  globePick: document.querySelector("#globe-pick"),
  rotation: document.querySelector("#toggle-rotation"),
  globeHint: document.querySelector("#globe-hint"),
  visitedSummary: document.querySelector("#visited-summary"),
  editNames: document.querySelector("#edit-names"),
  namesForm: document.querySelector("#names-form"),
  namesHint: document.querySelector("#names-hint"),
};

// Display names live in the database (/api/travelers); "User 1"/"User 2" until renamed.
const travelerNames = { user1: "User 1", user2: "User 2", both: "Together" };

const state = {
  regions: [],
  countries: [], // { id, name, continent, regions }, built from the regions
  visits: new Map(),
  me: null, // "user1" or "user2", from the certificate; null can only look
  selected: null,
  view: "regions", // or "countries": which shapes the globe shows. Visits are always per region.
  selectedCountry: null,
  openCountries: new Set(), // unfolded in the visited list
  stats: null,
  globe: null,
  visitedFilter: "all",
  rotating: initialRotation(),
};

// The last choice on this device wins; without one, turn unless the system asks for less motion.
function initialRotation() {
  try {
    const saved = localStorage.getItem("atlas-rotation");
    if (saved) return saved === "on";
  } catch {
    // Storage is blocked: use the default.
  }
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      message = (await response.json()).error || message;
    } catch {
      message = response.statusText || message;
    }
    throw new Error(message);
  }
  return response.json();
}

async function load() {
  try {
    const [topology, visitData, stats, travelerData, account, globeModule, threeModule] = await Promise.all([
      fetchJson("/data/regions.topojson"),
      fetchJson("/api/visits"),
      fetchJson("/api/stats?user=combined"),
      fetchJson("/api/travelers"),
      fetchJson("/api/me"),
      import("globe.gl"),
      import("three"),
    ]);

    state.globeFactory = globeModule.default;
    state.topology = topology;
    state.regions = feature(topology, topology.objects.regions).features;
    state.countries = groupByCountry(state.regions);
    state.visits = new Map(visitData.visits.map((visit) => [visit.id, visit]));
    state.stats = stats;
    applyNames(travelerData.travelers);
    applyRights(account.traveler);
    setupAddForm();
    renderStats();
    renderVisitedList();
    try {
      initializeGlobe(threeModule, topology);
    } catch (error) {
      ui.globe.innerHTML = `<div class="globe-error">The globe needs WebGL: ${escapeHtml(error.message)}. You can still add regions above.</div>`;
    }
    ui.count.textContent = state.regions.length.toLocaleString();
    refreshGlobe();
    renderSearchResults();
    window.addEventListener("resize", resizeGlobe);
    document.querySelector(".globe-loading")?.remove();
  } catch (error) {
    showStatus(`The atlas could not load: ${error.message}`, true);
    ui.globe.innerHTML = `<div class="globe-error">${escapeHtml(error.message)}</div>`;
  }
}

function groupByCountry(regions) {
  const countries = new Map();
  for (const place of regions) {
    const { countryId, countryName, continent } = place.properties;
    if (!countries.has(countryId)) countries.set(countryId, { id: countryId, name: countryName, continent, regions: [] });
    countries.get(countryId).regions.push(place);
  }
  for (const country of countries.values()) country.regions.sort((a, b) => a.properties.name.localeCompare(b.properties.name));
  return [...countries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Some countries have two regions with the same name (Cork city and county): add the type to those.
function regionLabel(place, country) {
  const { name, type } = place.properties;
  const twin = country.regions.some((other) => other !== place && other.properties.name === name);
  return twin && type ? `${name} (${type})` : name;
}

// Thousands of regions as separate 3D shapes are too slow to turn smoothly. So the land is painted
// once on the globe's surface, all borders are two line sets, and only visited regions and the
// selected one become shapes (refreshGlobe).
function initializeGlobe(three, topology) {
  const surface = new three.CanvasTexture(paintLand());
  surface.colorSpace = three.SRGBColorSpace;
  surface.anisotropy = 8;
  state.globe = state.globeFactory()(ui.globe)
    .width(ui.globe.clientWidth)
    .height(ui.globe.clientHeight)
    .backgroundColor("#08131c")
    .globeImageUrl(null)
    .globeMaterial(new three.MeshPhongMaterial({ map: surface, emissive: 0x06121b, shininess: 12 }))
    .showAtmosphere(true)
    .atmosphereColor("#3a8ba9")
    .atmosphereAltitude(0.13)
    .polygonsTransitionDuration(0)
    .polygonGeoJsonGeometry((item) => item.geometry)
    .polygonCapColor(placeColor)
    .polygonSideColor((place) => `${placeColor(place)}55`)
    .polygonStrokeColor((place) => (isSelected(place) ? "#fff0ce" : "#d5e3e8"))
    .polygonAltitude((place) => (isSelected(place) ? 0.012 : 0.004))
    .polygonCapCurvatureResolution(2)
    .onPolygonClick((place) => {
      if (state.view === "countries") openCountry(place.id);
      else openPlace(place);
    })
    .onGlobeClick(({ lat, lng }) => {
      const place = findRegion(state.regions, lng, lat);
      if (!place) return;
      if (state.view === "countries") openCountry(place.properties.countryId);
      else openPlace(place);
    });

  const shapes = topology.objects.regions;
  const sameCountry = (a, b) => a.properties.countryId === b.properties.countryId;
  const regionBorders = mesh(topology, shapes, (a, b) => a !== b && sameCountry(a, b));
  const countryBorders = mesh(topology, shapes, (a, b) => a === b || !sameCountry(a, b));
  state.regionLines = borderLines(three, regionBorders, "#7f9aa4", 0.4);
  state.globe.scene().add(
    state.regionLines,
    borderLines(three, countryBorders, "#a9c3cd", 0.75),
  );
  setupTooltip();

  const controls = state.globe.controls();
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = state.rotating;
  controls.autoRotateSpeed = 0.28;
  controls.minDistance = 110;
  controls.maxDistance = 380;
  controls.enablePan = false;
  state.globe.pointOfView({ lat: 18, lng: -18, altitude: 2.45 }, 0);
  ui.rotation.disabled = false;
}

function paintLand() {
  const canvas = document.createElement("canvas");
  canvas.width = 4096;
  canvas.height = 2048;
  const context = canvas.getContext("2d");
  context.fillStyle = colors.ocean;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.beginPath();
  for (const place of state.regions) {
    for (const ring of ringsOf(place.geometry)) {
      ring.forEach(([lng, lat], index) => {
        const x = ((lng + 180) / 360) * canvas.width;
        const y = ((90 - lat) / 180) * canvas.height;
        if (index) context.lineTo(x, y);
        else context.moveTo(x, y);
      });
      context.closePath();
    }
  }
  context.fillStyle = context.strokeStyle = colors.unvisited;
  context.fill("evenodd");
  context.stroke(); // closes the hairline gaps between neighbors
  return canvas;
}

function borderLines(three, { coordinates }, color, opacity) {
  const points = [];
  const add = (lng, lat) => {
    const { x, y, z } = state.globe.getCoords(lat, lng, 0.002);
    points.push(x, y, z);
  };
  for (const line of coordinates) {
    for (let index = 1; index < line.length; index += 1) {
      const [fromLng, fromLat] = line[index - 1];
      const [toLng, toLat] = line[index];
      // The map's own edges (the date line and the pole) are not borders.
      if (Math.abs(fromLng) > 179.99 && Math.abs(toLng) > 179.99) continue;
      if (fromLat < -89.9 && toLat < -89.9) continue;
      // Long straight lines would cut through the sphere: split them into 1-degree steps.
      const steps = Math.max(1, Math.ceil(Math.hypot(toLng - fromLng, toLat - fromLat)));
      for (let step = 0; step < steps; step += 1) {
        add(fromLng + ((toLng - fromLng) * step) / steps, fromLat + ((toLat - fromLat) * step) / steps);
        add(fromLng + ((toLng - fromLng) * (step + 1)) / steps, fromLat + ((toLat - fromLat) * (step + 1)) / steps);
      }
    }
  }
  const geometry = new three.BufferGeometry();
  geometry.setAttribute("position", new three.Float32BufferAttribute(points, 3));
  return new three.LineSegments(geometry, new three.LineBasicMaterial({ color, opacity, transparent: true }));
}

// Names the region (or country) under the mouse. Touch screens have no hover: a tap opens the card instead.
function setupTooltip() {
  let pending = null;
  const hide = () => {
    pending = null;
    ui.tooltip.hidden = true;
  };
  const show = () => {
    if (!pending) return;
    const { x, y } = pending;
    pending = null;
    const point = state.globe.toGlobeCoords(x, y);
    const place = point && findRegion(state.regions, point.lng, point.lat);
    ui.tooltip.hidden = !place;
    if (!place) return;
    const { name, countryName, countryId } = place.properties;
    ui.tooltip.innerHTML = state.view === "countries"
      ? `<strong>${escapeHtml(countryName)}</strong><span>${escapeHtml(countrySummary(countryById(countryId)))}</span>`
      : `<strong>${escapeHtml(name)}</strong><span>${escapeHtml(countryName)} · ${escapeHtml(visitedBy(state.visits.get(place.id)))}</span>`;
    ui.tooltip.style.left = `${Math.max(0, Math.min(x + 14, ui.globe.clientWidth - ui.tooltip.offsetWidth - 6))}px`;
    ui.tooltip.style.top = `${Math.max(0, Math.min(y + 14, ui.globe.clientHeight - ui.tooltip.offsetHeight - 6))}px`;
  };
  ui.globe.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || event.buttons) {
      hide();
      return;
    }
    const box = ui.globe.getBoundingClientRect();
    if (!pending) requestAnimationFrame(show);
    pending = { x: event.clientX - box.left, y: event.clientY - box.top };
  });
  ui.globe.addEventListener("pointerleave", hide);
  ui.globe.addEventListener("pointerdown", hide);
}

function renderRotation() {
  ui.rotation.textContent = state.rotating ? "Stop rotation" : "Resume rotation";
}

function toggleRotation() {
  state.rotating = !state.rotating;
  if (state.globe) state.globe.controls().autoRotate = state.rotating;
  try {
    localStorage.setItem("atlas-rotation", state.rotating ? "on" : "off");
  } catch {
    // Storage is blocked: the choice lasts until the page is closed.
  }
  renderRotation();
}

// Redraws the visited and selected shapes after a visit, the selection or the view changed.
function refreshGlobe() {
  if (!state.globe) return;
  const shapes = state.view === "countries"
    ? state.countries.filter((country) => countryVisit(country) || country === state.selectedCountry).map(countryShape)
    : state.regions.filter((place) => state.visits.has(place.id) || place === state.selected);
  state.regionLines.visible = state.view === "regions";
  // Wider triangles: a whole country needs far more of them than a region.
  state.globe.polygonCapCurvatureResolution(state.view === "countries" ? 5 : 2).polygonsData(shapes);
}

function setView(view) {
  if (state.view === view) return;
  state.view = view;
  state.selectedCountry = null;
  document.querySelectorAll("[data-view]").forEach((button) => {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  ui.globeHint.textContent = view === "countries" ? "Select a country to see its regions" : "Select a region to add it";
  ui.tooltip.hidden = true;
  if (state.selected) closePlace(); // also redraws
  else {
    renderGlobePick();
    refreshGlobe();
  }
}

function countryById(id) {
  return state.countries.find((country) => country.id === id) ?? null;
}

function countryShape(country) {
  country.shape ??= { id: country.id, geometry: outlineOf(state.topology, country.id) };
  return country.shape;
}

// A country is visited by whoever has been to at least one of its regions. Marks made on a whole
// country by older versions still count, as in the statistics.
function countryVisit(country) {
  const visits = [country, ...country.regions].map((place) => state.visits.get(place.id)).filter(Boolean);
  return visits.length
    ? { user1: visits.some((visit) => visit.user1), user2: visits.some((visit) => visit.user2) }
    : null;
}

function visitedRegions(country) {
  return country.regions.filter((place) => state.visits.has(place.id));
}

function countrySummary(country) {
  const visit = countryVisit(country);
  if (!visit) return "Not yet visited";
  return `${visitedRegions(country).length} of ${country.regions.length} regions · ${visitedBy(visit)}`;
}

function lookAt(regions, altitude) {
  const middle = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const centers = regions.map((place) => centroid(place.geometry));
  // The middle region, not the average: overseas territories must not pull France into the Atlantic.
  state.globe?.pointOfView({ lat: middle(centers.map(([, lat]) => lat)), lng: middle(centers.map(([lng]) => lng)), altitude }, 900);
}

function isSelected(place) {
  return place.id === (state.selected ?? state.selectedCountry)?.id;
}

// `place` is a region, or the shape of a country in the country view.
function placeColor(place) {
  if (isSelected(place)) return colors.selected;
  const country = place.properties ? null : countryById(place.id);
  const visit = country ? countryVisit(country) : state.visits.get(place.id);
  if (visit?.user1 && visit?.user2) return colors.both;
  if (visit?.user1) return colors.user1;
  if (visit?.user2) return colors.user2;
  return colors.unvisited;
}

function renderStats() {
  const { travelers, totals } = state.stats;
  const combined = travelers.combined;
  document.querySelector("#combined-countries").textContent = combined.countries.toLocaleString();
  document.querySelector("#combined-countries-total").textContent =
    `of ${totals.countries.toLocaleString()} mapped places`;
  document.querySelector("#combined-regions").textContent = combined.regions.toLocaleString();
  document.querySelector("#combined-regions-total").textContent =
    `of ${totals.regions.toLocaleString()} first-level regions`;
  document.querySelector("#shared-places").textContent = travelers.both.regions.toLocaleString();
  document.querySelector("#world-coverage").textContent = `${travelers.combined.countriesPercent}%`;
  document.querySelector("#traveler-cards").innerHTML = ["user1", "user2"].map((user) => {
    const person = travelers[user];
    const name = escapeHtml(travelerNames[user]);
    const initial = escapeHtml([...travelerNames[user]][0].toLocaleUpperCase());
    const userColor = user;
    return `
      <article class="traveler-card ${userColor}-card">
        <div class="traveler-card-top">
          <span class="traveler-avatar ${userColor}-avatar">${initial}</span>
          <div class="traveler-title">
            <h3>${name}</h3>
            <span class="traveler-caption">traveler</span>
          </div>
          <span class="traveler-percent">${person.countriesPercent}%</span>
        </div>
        <div class="traveler-measures">
          <div><strong>${person.countries.toLocaleString()}</strong><span>countries</span></div>
          <div><strong>${person.regions.toLocaleString()}</strong><span>regions</span></div>
        </div>
        <div class="progress-track"><span style="width:${Math.min(person.countriesPercent, 100)}%"></span></div>
        <div class="traveler-breakdown">
          <span><i class="legend-dot ${userColor}-dot"></i>${person.solo.regions} solo</span>
          <span><i class="legend-dot both-dot"></i>${person.shared.regions} together</span>
        </div>
      </article>`;
  }).join("") + `
    <article class="traveler-card together-card">
      <div class="traveler-card-top">
        <span class="traveler-avatar both-avatar">♡</span>
        <div><h3>Together</h3><span class="traveler-caption">shared adventures</span></div>
        <span class="traveler-percent">${travelers.both.countriesPercent}%</span>
      </div>
      <div class="traveler-measures">
        <div><strong>${travelers.both.countries.toLocaleString()}</strong><span>countries</span></div>
        <div><strong>${travelers.both.regions.toLocaleString()}</strong><span>regions</span></div>
      </div>
      <div class="progress-track pink-track"><span style="width:${Math.min(travelers.both.countriesPercent, 100)}%"></span></div>
      <div class="traveler-breakdown">
        <span><i class="legend-dot both-dot"></i>regions and countries you have both seen</span>
      </div>
    </article>`;
  renderContinents();
}

function renderContinents() {
  if (!state.stats) return;
  const selectedUser = ui.statsUser.value;
  const data = state.stats.continents
    .filter((continent) => continent.total.countries + continent.total.regions > 0)
    .map((continent) => {
      const user = continent[selectedUser];
      const countryPercent = continent.total.countries
        ? ((user.countries / continent.total.countries) * 100).toFixed(1)
        : "0.0";
      const regionPercent = continent.total.regions
        ? ((user.regions / continent.total.regions) * 100).toFixed(1)
        : "0.0";
      return `<tr>
        <th scope="row">${escapeHtml(continent.name)}</th>
        <td>${user.countries.toLocaleString()} <span>/ ${continent.total.countries.toLocaleString()} · ${countryPercent}%</span></td>
        <td>${user.regions.toLocaleString()} <span>/ ${continent.total.regions.toLocaleString()} · ${regionPercent}%</span></td>
      </tr>`;
    });
  ui.continentStats.innerHTML = data.length ? data.join("") : '<tr><td colspan="3">No places in this view.</td></tr>';
}

function renderSearchResults() {
  const query = ui.search.value.trim().toLocaleLowerCase();
  if (!query) {
    ui.results.innerHTML = '<p class="search-hint">Search a region or a country.</p>';
    return;
  }
  const results = state.regions
    .filter((place) => {
      const { name, countryName, continent, code } = place.properties;
      return [name, countryName, continent, code].some((value) =>
        value?.toLocaleLowerCase().includes(query)
      );
    })
    .slice(0, 8);
  if (!results.length) {
    ui.results.innerHTML = '<p class="search-hint">No matching regions.</p>';
    return;
  }
  ui.results.innerHTML = results.map((place, index) => {
    const { name, countryName } = place.properties;
    return `<button type="button" class="search-result" role="option" aria-selected="false" data-result="${index}">
      <span class="result-marker" style="--marker:${placeColor(place)}"></span>
      <span><strong>${escapeHtml(name)}</strong><small>${escapeHtml(countryName)}</small></span>
      <span class="result-arrow" aria-hidden="true">↗</span>
    </button>`;
  }).join("");
  ui.results.querySelectorAll("[data-result]").forEach((button) => {
    button.addEventListener("click", () => {
      const place = results[Number(button.dataset.result)];
      openPlace(place);
      lookAt([place], 1.1);
    });
  });
}

function openPlace(place) {
  setView("regions");
  state.selected = place;
  refreshGlobe();
  renderGlobePick();
  const visit = state.visits.get(place.id);
  const locked = detailsLocked(visit) ? "disabled" : "";
  const { name, countryName, type } = place.properties;
  ui.placePanel.innerHTML = `
    <div class="selected-place">
      <div class="selected-place-heading">
        <div><p class="eyebrow">Selected region</p><h2>${escapeHtml(name)}</h2><p class="place-context">${escapeHtml(countryName)}${type ? ` · ${escapeHtml(type)}` : ""}</p></div>
        <button type="button" class="close-place" aria-label="Close place details">×</button>
      </div>
      <form id="visit-form" class="visit-form">
        <fieldset>
          <legend>Who has been here?</legend>
          <label class="traveler-check user1-check">
            <input name="user1" type="checkbox" ${visit?.user1 ? "checked" : ""} ${canToggle(visit, "user1") ? "" : "disabled"} />
            <span class="check-mark"></span><span>${escapeHtml(travelerNames.user1)}</span>
          </label>
          <label class="traveler-check user2-check">
            <input name="user2" type="checkbox" ${visit?.user2 ? "checked" : ""} ${canToggle(visit, "user2") ? "" : "disabled"} />
            <span class="check-mark"></span><span>${escapeHtml(travelerNames.user2)}</span>
          </label>
        </fieldset>
        <label class="field-label" for="visited-on">Visit date <span>optional</span></label>
        <input id="visited-on" name="visitedOn" type="date" value="${escapeHtml(visit?.visitedOn || "")}" ${locked} />
        <label class="field-label" for="visit-notes">Trip notes <span>optional</span></label>
        <textarea id="visit-notes" name="notes" rows="3" maxlength="2000" placeholder="A small detail worth remembering…" ${locked}>${escapeHtml(visit?.notes || "")}</textarea>
        <div class="form-actions">
          <button class="save-visit" type="submit" ${state.me ? "" : "disabled"}>Save this region</button>
          <span class="save-hint" id="save-hint">${rightsHint(visit)}</span>
        </div>
      </form>
    </div>`;
  ui.placePanel.querySelector(".close-place").addEventListener("click", closePlace);
  ui.placePanel.querySelector("#visit-form").addEventListener("submit", (event) => saveVisit(event, place));
  renderSearchResults();
}

const asVisit = (visit, changes = {}) => ({
  user1: Boolean(visit?.user1), user2: Boolean(visit?.user2), visitedOn: visit?.visitedOn || null, notes: visit?.notes || "", ...changes,
});

// Date and notes belong to whoever added the place (permissions.js).
function detailsLocked(visit) {
  return !state.me || visit?.owner === otherTraveler(state.me);
}

// The other traveler's box opens only on a place that is new, mine alone, or added for both.
function canToggle(visit, traveler) {
  if (!state.me) return false;
  return traveler === state.me || !visit?.[traveler] || visit.owner === "both";
}

function rightsHint(visit) {
  if (!state.me) return "Your certificate is not linked to a traveler: you can only look.";
  return detailsLocked(visit) ? `Added by ${escapeHtml(travelerNames[visit.owner])}: you can only add or remove yourself.` : "";
}

// Taking a place off the list: all of it when allowed, otherwise only my own name. null: neither.
function removalOf(visit) {
  const all = { user1: false, user2: false, visitedOn: null, notes: "" };
  if (!whyRefused(state.me, visit, all)) return all;
  return state.me && visit[state.me] ? asVisit(visit, { [state.me]: false }) : null;
}

function visitedBy(visit) {
  const names = [visit?.user1 && travelerNames.user1, visit?.user2 && travelerNames.user2].filter(Boolean);
  return names.length ? `Visited by ${names.join(" & ")}` : "Not yet visited";
}

// The card over the globe: name of the clicked region, and one click to add it for either or both.
// A country is only shown: it can be opened, not added.
function renderGlobePick() {
  if (state.selectedCountry) {
    renderCountryPick(state.selectedCountry);
    return;
  }
  const place = state.selected;
  ui.globePick.hidden = !place;
  if (!place) {
    ui.globePick.innerHTML = "";
    return;
  }
  const visit = state.visits.get(place.id);
  const who = whoOf(visit);
  const { name, countryName } = place.properties;
  const button = (value, label) => {
    const active = value === "both" ? who === "both" : Boolean(visit?.[value]);
    const refused = whyRefused(state.me, visit, pickResult(visit, value));
    return `<button type="button" class="pick-option ${value}-pick" data-pick="${value}" aria-pressed="${active}" ${refused ? `disabled title="${escapeHtml(refused)}"` : ""}>${active ? "✓" : "+"} ${escapeHtml(label)}</button>`;
  };
  ui.globePick.innerHTML = `
    <div class="globe-pick-heading">
      <div><strong>${escapeHtml(name)}</strong><span>${escapeHtml(countryName)} · ${escapeHtml(visitedBy(visit))}</span></div>
      <button type="button" class="close-place" data-pick-close aria-label="Close">×</button>
    </div>
    <div class="pick-options">${button("user1", travelerNames.user1)}${button("user2", travelerNames.user2)}${button("both", "Both of us")}</div>`;
}

// What a click on one of the three buttons of the card makes of a visit.
function pickResult(visit, value) {
  const both = Boolean(visit?.user1 && visit?.user2);
  const next = asVisit(visit, value === "both" ? { user1: !both, user2: !both } : { [value]: !visit?.[value] });
  return next.user1 || next.user2 ? next : { ...next, visitedOn: null, notes: "" };
}

function renderCountryPick(country) {
  const visited = visitedRegions(country);
  const shown = visited.slice(0, 8).map((place) => regionLabel(place, country));
  if (visited.length > shown.length) shown.push(`${visited.length - shown.length} more`);
  ui.globePick.hidden = false;
  ui.globePick.innerHTML = `
    <div class="globe-pick-heading">
      <div><strong>${escapeHtml(country.name)}</strong><span>${escapeHtml(countrySummary(country))}</span>
        ${shown.length ? `<span>${escapeHtml(shown.join(", "))}</span>` : ""}</div>
      <button type="button" class="close-place" data-pick-close aria-label="Close">×</button>
    </div>
    <button type="button" class="pick-option pick-regions" data-pick-regions>Show its regions</button>`;
}

function openCountry(id) {
  const country = countryById(id);
  if (!country) return;
  setView("countries");
  state.selectedCountry = country;
  renderGlobePick();
  refreshGlobe();
}

// From a country to its regions: on the globe, and in the "Add a region" form.
function showRegionsOf(country) {
  setView("regions");
  lookAt(country.regions, 1.5);
  ui.addCountry.value = country.id;
  ui.addRegion.value = "";
  renderRegionOptions();
  setAddHint("");
}

async function onGlobePick(event) {
  if (event.target.closest("[data-pick-close]")) {
    closePlace();
    return;
  }
  if (event.target.closest("[data-pick-regions]")) {
    showRegionsOf(state.selectedCountry);
    return;
  }
  const value = event.target.closest("[data-pick]")?.dataset.pick;
  const place = state.selected;
  if (!value || !place) return;
  const visit = state.visits.get(place.id);
  const next = pickResult(visit, value);
  const { name } = place.properties;
  const keep = next.user1 || next.user2;
  if (keep && !detailsLocked(visit)) {
    // Keep a date or note already typed in the details form, not only the saved ones.
    const { visitedOn, notes } = ui.placePanel.querySelector("#visit-form").elements;
    next.visitedOn = visitedOn.value || null;
    next.notes = notes.value;
  }
  if (!keep && !window.confirm(`Remove ${name} from the list? Its date and notes are deleted too.`)) return;
  ui.globePick.querySelectorAll("[data-pick]").forEach((item) => { item.disabled = true; });
  try {
    await putVisit(place.id, next);
    // Another region may have been picked while this one was saving.
    if (state.selected === place) {
      openPlace(place);
      ui.globePick.querySelector(`[data-pick="${value}"]`).focus();
    }
    showStatus(keep ? `${name}: ${visitedBy(next)}.` : `${name} removed.`);
  } catch (error) {
    showStatus(`Could not save ${name}: ${error.message}`, true);
    if (state.selected === place) renderGlobePick();
  }
}

function closePlace() {
  state.selected = null;
  state.selectedCountry = null;
  ui.placePanel.innerHTML = `
    <div class="empty-selection">
      <span class="empty-globe" aria-hidden="true">◎</span>
      <p class="eyebrow">Make it yours</p>
      <h2>Pick a region on the globe</h2>
      <p>Select a state, province, or region to add it, with a date and notes.</p>
    </div>`;
  renderGlobePick();
  refreshGlobe();
  renderSearchResults();
}

async function saveVisit(event, place) {
  event.preventDefault();
  const form = event.currentTarget;
  // Not FormData: it leaves out the disabled fields.
  const { user1, user2, visitedOn, notes } = form.elements;
  const saveButton = form.querySelector(".save-visit");
  const hint = form.querySelector("#save-hint");
  saveButton.disabled = true;
  hint.textContent = "Saving…";
  try {
    await putVisit(place.id, {
      user1: user1.checked,
      user2: user2.checked,
      visitedOn: visitedOn.value || null,
      notes: notes.value,
    });
    if (state.selected === place) openPlace(place);
    showStatus(`${place.properties.name} saved.`);
  } catch (error) {
    hint.textContent = error.message;
    showStatus(`Could not save this place: ${error.message}`, true);
  } finally {
    const button = ui.placePanel.querySelector(".save-visit");
    if (button) button.disabled = !state.me;
  }
}

// Saves one place and refreshes everything that shows visits: totals, list, globe colors.
async function putVisit(placeId, visit) {
  const response = await fetchJson(`/api/visits/${encodeURIComponent(placeId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(visit),
  });
  state.visits = new Map(response.visits.map((item) => [item.id, item]));
  state.stats = await fetchJson(`/api/stats?user=${ui.statsUser.value}`);
  renderStats();
  renderVisitedList();
  renderRegionOptions();
  if (state.selectedCountry) renderGlobePick();
  refreshGlobe();
  renderSearchResults();
}

function whoOf(visit) {
  if (visit?.user1 && visit?.user2) return "both";
  if (visit?.user1) return "user1";
  if (visit?.user2) return "user2";
  return null;
}

function travelersFor(who) {
  return { user1: who === "user1" || who === "both", user2: who === "user2" || who === "both" };
}

function selectedCountry() {
  return state.countries.find((country) => country.id === ui.addCountry.value) ?? null;
}

function setupAddForm() {
  ui.addCountry.insertAdjacentHTML("beforeend", state.countries
    .map((country) => `<option value="${escapeHtml(country.id)}">${escapeHtml(country.name)}</option>`).join(""));
  ui.addCountry.disabled = false;
  ui.addCountry.addEventListener("change", () => {
    ui.addRegion.value = "";
    renderRegionOptions();
    setAddHint("");
    const country = selectedCountry();
    if (country) lookAt(country.regions, 1.5);
  });
  ui.addRegion.addEventListener("change", () => setAddHint(""));
  ui.addForm.addEventListener("submit", addRegion);
  renderRegionOptions();
}

// Lists only the chosen country's regions, and says who has already been to each.
function renderRegionOptions() {
  const country = selectedCountry();
  const chosen = ui.addRegion.value;
  ui.addRegion.disabled = !country;
  ui.addForm.querySelector("#add-submit").disabled = !country || !state.me;
  if (!country) {
    ui.addRegion.innerHTML = '<option value="">Choose a country first</option>';
    return;
  }
  const visited = country.regions.filter((place) => state.visits.has(place.id)).length;
  ui.addRegion.innerHTML = `<option value="">Choose a region (${visited} of ${country.regions.length} visited)</option>` +
    country.regions.map((place) => {
      const who = whoOf(state.visits.get(place.id));
      const mark = who ? ` ✓ ${who === "both" ? "both of us" : travelerNames[who]}` : "";
      return `<option value="${escapeHtml(place.id)}">${escapeHtml(regionLabel(place, country) + mark)}</option>`;
    }).join("");
  ui.addRegion.value = chosen;
  if (ui.addRegion.selectedIndex < 0) ui.addRegion.value = "";
}

function setAddHint(message, isError = false) {
  ui.addHint.textContent = message;
  ui.addHint.classList.toggle("error-hint", isError);
}

async function addRegion(event) {
  event.preventDefault();
  const data = new FormData(ui.addForm);
  const place = state.regions.find((item) => item.id === data.get("region"));
  const button = ui.addForm.querySelector("#add-submit");
  if (button.disabled) return; // a save is already running (Enter pressed twice)
  if (!place) {
    setAddHint("Choose a region from the list.", true);
    ui.addRegion.focus();
    return;
  }
  // Adding never takes anyone off a region: User 1 added to a User 2-only region makes it shared.
  const existing = state.visits.get(place.id);
  const chosen = travelersFor(String(data.get("who")));
  const visit = asVisit(existing, {
    user1: chosen.user1 || Boolean(existing?.user1),
    user2: chosen.user2 || Boolean(existing?.user2),
  });
  if (!detailsLocked(existing)) visit.visitedOn = data.get("visitedOn") || visit.visitedOn;
  button.disabled = true;
  setAddHint("Saving…");
  try {
    await putVisit(place.id, visit);
    // The country stays chosen, ready for its next region.
    ui.addRegion.value = "";
    ui.addForm.querySelector("#add-date").value = "";
    if (state.selected === place) openPlace(place);
    setAddHint(`${place.properties.name}: ${visitedBy(visit)}.`);
  } catch (error) {
    setAddHint(error.message, true);
    showStatus(`Could not add ${place.properties.name}: ${error.message}`, true);
  } finally {
    button.disabled = !selectedCountry() || !state.me;
  }
}

// Puts the stored names everywhere the page shows them (static labels marked data-name).
function applyNames(names) {
  travelerNames.user1 = names.user1;
  travelerNames.user2 = names.user2;
  document.querySelectorAll("[data-name]").forEach((element) => {
    element.textContent = travelerNames[element.dataset.name];
  });
}

// Each traveler adds for themselves or for both, and renames only themselves.
function applyRights(traveler) {
  state.me = traveler;
  for (const id of ["user1", "user2"]) {
    ui.addForm.querySelector(`[name=who][value=${id}]`).disabled = id !== traveler;
    ui.namesForm.elements[id].disabled = id !== traveler;
  }
  ui.addForm.querySelector("[name=who][value=both]").disabled = !traveler;
  ui.editNames.hidden = !traveler;
  if (traveler) ui.addForm.querySelector(`[name=who][value=${traveler}]`).checked = true;
  else setAddHint("Your certificate is not linked to a traveler: you can only look.", true);
}

function toggleNamesForm(open) {
  ui.namesForm.hidden = !open;
  ui.editNames.setAttribute("aria-expanded", String(open));
  ui.namesHint.textContent = "";
  if (!open) return;
  ui.namesForm.elements.user1.value = travelerNames.user1;
  ui.namesForm.elements.user2.value = travelerNames.user2;
  ui.namesForm.elements[state.me].select();
}

async function saveNames(event) {
  event.preventDefault();
  const button = ui.namesForm.querySelector("button[type=submit]");
  button.disabled = true;
  ui.namesHint.textContent = "Saving…";
  try {
    const name = ui.namesForm.elements[state.me].value.trim();
    if (name !== travelerNames[state.me]) {
      const response = await fetchJson(`/api/travelers/${state.me}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      applyNames(response.travelers);
    }
    toggleNamesForm(false);
    ui.editNames.focus();
    showStatus(`Name saved: ${travelerNames[state.me]}.`);
  } catch (error) {
    ui.namesHint.textContent = error.message;
  } finally {
    button.disabled = false;
    renderStats();
    renderVisitedList();
    renderRegionOptions();
    renderSearchResults();
    if (state.selected) openPlace(state.selected);
    else renderGlobePick();
  }
}

function formatDate(value) {
  if (!value) return "";
  return new Date(`${value}T00:00:00Z`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

function renderVisitedList() {
  const filter = state.visitedFilter;
  const matches = (visit) => {
    const who = whoOf(visit);
    return Boolean(who) && (filter === "all" || (filter === "both" ? who === "both" : Boolean(visit[filter])));
  };
  const groups = state.countries
    .map((country) => ({
      country,
      rows: [
        // Marks made on a whole country by older versions stay visible, so they can be removed.
        { id: country.id, name: "Whole country", visit: state.visits.get(country.id) },
        ...country.regions.map((place) => ({ id: place.id, name: regionLabel(place, country), visit: state.visits.get(place.id) })),
      ].filter(({ visit }) => matches(visit)),
    }))
    .filter(({ rows }) => rows.length);
  document.querySelectorAll("[data-visited]").forEach((button) => {
    const active = button.dataset.visited === filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  const count = groups.reduce((sum, { country, rows }) => sum + rows.filter(({ id }) => id !== country.id).length, 0);
  ui.visitedSummary.textContent = `${count} ${count === 1 ? "region" : "regions"} in ${groups.length} ${groups.length === 1 ? "country" : "countries"}`;
  if (!groups.length) {
    ui.visitedList.innerHTML = `<li class="visited-empty">${filter === "all"
      ? "No regions yet. Add the first one with the form or on the globe."
      : `No regions for ${filter === "both" ? "the two of you together" : escapeHtml(travelerNames[filter])} yet.`}</li>`;
    return;
  }
  ui.visitedList.innerHTML = groups.map(({ country, rows }) => `<li class="visited-country">
    <details data-country="${escapeHtml(country.id)}" ${state.openCountries.has(country.id) ? "open" : ""}>
      <summary><strong>${escapeHtml(country.name)}</strong><span>${rows.filter(({ id }) => id !== country.id).length} of ${country.regions.length}</span></summary>
      <ul class="visited-rows">` + rows.map(({ id, name, visit }) => {
    const who = whoOf(visit);
    const date = formatDate(visit.visitedOn);
    const allowed = (value) => value === who || !whyRefused(state.me, visit, asVisit(visit, travelersFor(value)));
    const removal = removalOf(visit);
    const removeLabel = removal && (removal.user1 || removal.user2) ? "Remove yourself from" : "Remove";
    return `<li class="visited-row" data-place="${escapeHtml(id)}" data-label="${escapeHtml(id === country.id ? country.name : name)}">
      <span class="legend-dot ${who}-dot" aria-hidden="true"></span>
      <button type="button" class="visited-name" data-action="open" title="Show on the globe">
        <strong>${escapeHtml(name)}</strong>${date ? `<small>${escapeHtml(date)}</small>` : ""}
      </button>
      <label class="sr-only" for="who-${escapeHtml(id)}">Who visited ${escapeHtml(name)}</label>
      <select class="visited-who" id="who-${escapeHtml(id)}" data-action="who" ${["user1", "user2", "both"].some((value) => value !== who && allowed(value)) ? "" : "disabled"}>
        ${["user1", "user2", "both"].map((value) => `<option value="${value}" ${value === who ? "selected" : ""} ${allowed(value) ? "" : "disabled"}>${value === "both" ? "Both" : escapeHtml(travelerNames[value])}</option>`).join("")}
      </select>
      <button type="button" class="visited-remove" data-action="remove" aria-label="${removeLabel} ${escapeHtml(name)}" title="${removal ? removeLabel : "Only the traveler who added it can remove it"}" ${removal ? "" : "disabled"}>×</button>
    </li>`;
  }).join("") + "</ul></details></li>").join("");
}

async function onVisitedAction(event) {
  const row = event.target.closest(".visited-row");
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!row || !action) return;
  if (event.type === "click" && action === "who") return;
  const { place: id, label } = row.dataset;
  const visit = state.visits.get(id);
  const place = state.regions.find((item) => item.id === id); // undefined for a whole country
  if (action === "open") {
    if (place) openPlace(place);
    else openCountry(id);
    lookAt(place ? [place] : state.countries.find((country) => country.id === id).regions, place ? 1.1 : 1.5);
    document.querySelector(".explorer").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  row.querySelectorAll("select, button").forEach((control) => { control.disabled = true; });
  try {
    if (action === "who") {
      await putVisit(id, asVisit(visit, travelersFor(event.target.value)));
      showStatus(`${label} updated.`);
      if (place && state.selected === place) openPlace(place);
    } else if (action === "remove") {
      const removal = removalOf(visit);
      const partly = removal.user1 || removal.user2;
      if (!window.confirm(partly
        ? `Remove yourself from ${label}? It stays on the list for ${travelerNames[otherTraveler(state.me)]}.`
        : `Remove ${label} from the list? Its date and notes are deleted too.`)) {
        renderVisitedList();
        return;
      }
      await putVisit(id, removal);
      if (place && state.selected === place) closePlace();
      showStatus(`${label} removed.`);
    }
  } catch (error) {
    showStatus(`Could not update ${label}: ${error.message}`, true);
    renderVisitedList();
  }
}

// Rough center of the largest ring, good enough to turn the globe toward a place.
function centroid(geometry) {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const ring = polygons.map((polygon) => polygon[0]).sort((a, b) => b.length - a.length)[0];
  const sum = ring.reduce((acc, [lng, lat]) => [acc[0] + lng, acc[1] + lat], [0, 0]);
  return [sum[0] / ring.length, sum[1] / ring.length];
}

function resizeGlobe() {
  if (!state.globe) return;
  state.globe.width(ui.globe.clientWidth).height(ui.globe.clientHeight);
}

function showStatus(message, isError = false) {
  ui.status.textContent = message;
  ui.status.classList.toggle("error-status", isError);
  clearTimeout(showStatus.timeout);
  showStatus.timeout = setTimeout(() => {
    ui.status.textContent = "";
    ui.status.classList.remove("error-status");
  }, 5000);
}

ui.search.addEventListener("input", renderSearchResults);
ui.visitedList.addEventListener("click", onVisitedAction);
ui.globePick.addEventListener("click", onGlobePick);
ui.rotation.addEventListener("click", toggleRotation);
ui.editNames.addEventListener("click", () => toggleNamesForm(ui.namesForm.hidden));
ui.namesForm.addEventListener("submit", saveNames);
document.querySelector("#cancel-names").addEventListener("click", () => toggleNamesForm(false));
ui.visitedList.addEventListener("change", onVisitedAction);
// The list is rebuilt after each change: remember which countries are unfolded. (toggle does not bubble.)
ui.visitedList.addEventListener("toggle", (event) => {
  const { country } = event.target.dataset;
  if (!country || !event.target.isConnected) return;
  if (event.target.open) state.openCountries.add(country);
  else state.openCountries.delete(country);
}, true);
document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});
document.querySelectorAll("[data-visited]").forEach((button) => {
  button.addEventListener("click", () => {
    state.visitedFilter = button.dataset.visited;
    renderVisitedList();
  });
});
ui.statsUser.addEventListener("change", async () => {
  try {
    state.stats = await fetchJson(`/api/stats?user=${ui.statsUser.value}`);
    renderStats();
  } catch (error) {
    showStatus(`Could not load statistics: ${error.message}`, true);
  }
});
document.querySelector("#reset-view").addEventListener("click", () => {
  state.globe?.pointOfView({ lat: 18, lng: -18, altitude: 2.45 }, 800);
});
document.addEventListener("keydown", (event) => {
  if (
    event.key === "/" &&
    !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)
  ) {
    event.preventDefault();
    ui.search.focus();
  }
  if (event.key === "Escape" && (state.selected || state.selectedCountry)) closePlace();
});

renderRotation();
load();
