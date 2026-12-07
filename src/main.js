import { feature } from "topojson-client";
import "./styles.css";

const colors = {
  user1: "#4ca9e8",
  user2: "#a98bff",
  both: "#f276a9",
  unvisited: "#344955",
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
  addOptions: document.querySelector("#country-options"),
  addHint: document.querySelector("#add-hint"),
  visitedList: document.querySelector("#visited-list"),
};

// Display names live in the database (/api/travelers); "User 1"/"User 2" until renamed.
const travelerNames = { user1: "User 1", user2: "User 2", both: "Together" };

const state = {
  layer: "countries",
  features: { countries: [], regions: [] },
  loadedLayers: new Set(),
  visits: new Map(),
  selected: null,
  stats: null,
  globe: null,
  visitedFilter: "all",
};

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
    const [countriesTopology, visitData, stats, travelerData, globeModule, threeModule] = await Promise.all([
      fetchJson("/data/countries.topojson"),
      fetchJson("/api/visits"),
      fetchJson("/api/stats?user=combined"),
      fetchJson("/api/travelers"),
      import("globe.gl"),
      import("three"),
    ]);

    state.globeFactory = globeModule.default;
    state.globeMaterial = threeModule.MeshPhongMaterial;
    state.features.countries = feature(countriesTopology, countriesTopology.objects.countries).features;
    state.loadedLayers.add("countries");
    state.visits = new Map(visitData.visits.map((visit) => [visit.id, visit]));
    state.stats = stats;
    applyNames(travelerData.travelers);
    setupAddForm();
    renderStats();
    renderVisitedList();
    try {
      initializeGlobe();
    } catch (error) {
      ui.globe.innerHTML = `<div class="globe-error">The globe needs WebGL: ${escapeHtml(error.message)}. You can still add countries above.</div>`;
    }
    renderLayer();
    window.addEventListener("resize", resizeGlobe);
    document.querySelector(".globe-loading")?.remove();
  } catch (error) {
    showStatus(`The atlas could not load: ${error.message}`, true);
    ui.globe.innerHTML = `<div class="globe-error">${escapeHtml(error.message)}</div>`;
  }
}

function initializeGlobe() {
  state.globe = state.globeFactory()(ui.globe)
    .width(ui.globe.clientWidth)
    .height(ui.globe.clientHeight)
    .backgroundColor("#08131c")
    .globeImageUrl(null)
    .globeMaterial(new state.globeMaterial({
      color: 0x112c3b,
      emissive: 0x06121b,
      shininess: 12,
    }))
    .showAtmosphere(true)
    .atmosphereColor("#3a8ba9")
    .atmosphereAltitude(0.13)
    .polygonsData([])
    .polygonGeoJsonGeometry((item) => item.geometry)
    .polygonCapColor(placeColor)
    .polygonSideColor((place) => `${placeColor(place)}55`)
    .polygonStrokeColor((place) => (place.id === state.selected?.id ? "#fff0ce" : "#7f9aa4"))
    .polygonAltitude((place) => (place.id === state.selected?.id ? 0.016 : 0.003))
    .polygonCapCurvatureResolution(2.5)
    .polygonLabel((place) => {
      const visit = state.visits.get(place.id);
      const names = [visit?.user1 && travelerNames.user1, visit?.user2 && travelerNames.user2].filter(Boolean).map(escapeHtml);
      const owner = names.length ? names.join(" & ") : "Not yet visited";
      const subline = place.properties.kind === "region" ? place.properties.countryName : place.properties.continent;
      return `<div class="globe-tooltip"><strong>${escapeHtml(place.properties.name)}</strong><span>${escapeHtml(subline)} · ${owner}</span></div>`;
    })
    .onPolygonClick((place) => openPlace(place));

  const controls = state.globe.controls();
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.28;
  controls.minDistance = 110;
  controls.maxDistance = 380;
  controls.enablePan = false;
  state.globe.pointOfView({ lat: 18, lng: -18, altitude: 2.45 }, 0);
}

function placeColor(place) {
  if (place.id === state.selected?.id) return colors.selected;
  const visit = state.visits.get(place.id);
  if (visit?.user1 && visit?.user2) return colors.both;
  if (visit?.user1) return colors.user1;
  if (visit?.user2) return colors.user2;
  return colors.unvisited;
}

function renderLayer() {
  const places = state.features[state.layer];
  if (state.globe) {
    state.globe.polygonsData(places);
    state.globe.polygonCapCurvatureResolution(state.layer === "countries" ? 5 : 2);
  }
  ui.count.textContent = places.length.toLocaleString();
  document.querySelectorAll(".layer-button[data-layer]").forEach((button) => {
    const active = button.dataset.layer === state.layer;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  renderSearchResults();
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
  const shared = travelers.both.countries + travelers.both.regions;
  document.querySelector("#shared-places").textContent = shared.toLocaleString();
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
            <button type="button" class="rename-button" data-rename="${user}" aria-label="Rename ${name}" title="Rename">✎</button>
            <span class="traveler-caption">traveler</span>
          </div>
          <span class="traveler-percent">${person.countriesPercent}%</span>
        </div>
        <form class="rename-form" data-rename-form="${user}" hidden>
          <label class="sr-only" for="rename-${user}">New name for ${name}</label>
          <input id="rename-${user}" name="name" maxlength="40" value="${name}" required />
          <button type="submit" class="save-visit">Save</button>
          <button type="button" class="text-button" data-rename-cancel>Cancel</button>
        </form>
        <div class="traveler-measures">
          <div><strong>${person.countries.toLocaleString()}</strong><span>countries</span></div>
          <div><strong>${person.regions.toLocaleString()}</strong><span>regions</span></div>
        </div>
        <div class="progress-track"><span style="width:${Math.min(person.countriesPercent, 100)}%"></span></div>
        <div class="traveler-breakdown">
          <span><i class="legend-dot ${userColor}-dot"></i>${person.solo.countries + person.solo.regions} solo</span>
          <span><i class="legend-dot both-dot"></i>${person.shared.countries + person.shared.regions} together</span>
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
        <span><i class="legend-dot both-dot"></i>visited by both</span>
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
    ui.results.innerHTML = '<p class="search-hint">Search a name, country, or region.</p>';
    return;
  }
  const results = state.features[state.layer]
    .filter((place) => {
      const { name, countryName, continent, code } = place.properties;
      return [name, countryName, continent, code].some((value) =>
        value?.toLocaleLowerCase().includes(query)
      );
    })
    .slice(0, 8);
  if (!results.length) {
    ui.results.innerHTML = '<p class="search-hint">No matching places in this layer.</p>';
    return;
  }
  ui.results.innerHTML = results.map((place, index) => {
    const { name, countryName, continent } = place.properties;
    const subtitle = place.properties.kind === "region" ? countryName : continent;
    return `<button type="button" class="search-result" role="option" aria-selected="false" data-result="${index}">
      <span class="result-marker" style="--marker:${placeColor(place)}"></span>
      <span><strong>${escapeHtml(name)}</strong><small>${escapeHtml(subtitle)}</small></span>
      <span class="result-arrow" aria-hidden="true">↗</span>
    </button>`;
  }).join("");
  ui.results.querySelectorAll("[data-result]").forEach((button) => {
    button.addEventListener("click", () => openPlace(results[Number(button.dataset.result)]));
  });
}

function openPlace(place) {
  state.selected = place;
  state.globe?.polygonsData(state.features[state.layer]);
  const visit = state.visits.get(place.id);
  const { name, countryName, continent, type, kind } = place.properties;
  const heading = kind === "region" ? "Administrative region" : "Country / territory";
  const context = kind === "region" ? countryName : continent;
  ui.placePanel.innerHTML = `
    <div class="selected-place">
      <div class="selected-place-heading">
        <div><p class="eyebrow">${heading}</p><h2>${escapeHtml(name)}</h2><p class="place-context">${escapeHtml(context)}${type ? ` · ${escapeHtml(type)}` : ""}</p></div>
        <button type="button" class="close-place" aria-label="Close place details">×</button>
      </div>
      <form id="visit-form" class="visit-form">
        <fieldset>
          <legend>Who has been here?</legend>
          <label class="traveler-check user1-check">
            <input name="user1" type="checkbox" ${visit?.user1 ? "checked" : ""} />
            <span class="check-mark"></span><span>${escapeHtml(travelerNames.user1)}</span>
          </label>
          <label class="traveler-check user2-check">
            <input name="user2" type="checkbox" ${visit?.user2 ? "checked" : ""} />
            <span class="check-mark"></span><span>${escapeHtml(travelerNames.user2)}</span>
          </label>
        </fieldset>
        <label class="field-label" for="visited-on">Visit date <span>optional</span></label>
        <input id="visited-on" name="visitedOn" type="date" value="${escapeHtml(visit?.visitedOn || "")}" />
        <label class="field-label" for="visit-notes">Trip notes <span>optional</span></label>
        <textarea id="visit-notes" name="notes" rows="3" maxlength="2000" placeholder="A small detail worth remembering…">${escapeHtml(visit?.notes || "")}</textarea>
        <div class="form-actions">
          <button class="save-visit" type="submit">Save this place</button>
          <span class="save-hint" id="save-hint"></span>
        </div>
      </form>
    </div>`;
  ui.placePanel.querySelector(".close-place").addEventListener("click", closePlace);
  ui.placePanel.querySelector("#visit-form").addEventListener("submit", (event) => saveVisit(event, place));
  renderSearchResults();
}

function closePlace() {
  state.selected = null;
  ui.placePanel.innerHTML = `
    <div class="empty-selection">
      <span class="empty-globe" aria-hidden="true">◎</span>
      <p class="eyebrow">Make it yours</p>
      <h2>Pick a place on the globe</h2>
      <p>Choose a country or zoom in to mark a state, province, or region.</p>
    </div>`;
  state.globe?.polygonsData(state.features[state.layer]);
  renderSearchResults();
}

async function saveVisit(event, place) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const saveButton = form.querySelector(".save-visit");
  const hint = form.querySelector("#save-hint");
  saveButton.disabled = true;
  hint.textContent = "Saving…";
  try {
    await putVisit(place.id, {
      user1: data.has("user1"),
      user2: data.has("user2"),
      visitedOn: data.get("visitedOn") || null,
      notes: data.get("notes") || "",
    });
    openPlace(place);
    showStatus(`${place.properties.name} saved.`);
  } catch (error) {
    hint.textContent = error.message;
    showStatus(`Could not save this place: ${error.message}`, true);
  } finally {
    const button = ui.placePanel.querySelector(".save-visit");
    if (button) button.disabled = false;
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
  state.globe?.polygonsData(state.features[state.layer]);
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

function countryByName(value) {
  const wanted = value.trim().toLocaleLowerCase();
  if (!wanted) return null;
  return state.features.countries.find((place) => place.properties.name.toLocaleLowerCase() === wanted)
    ?? state.features.countries.find((place) => place.properties.code?.toLocaleLowerCase() === wanted)
    ?? null;
}

function setupAddForm() {
  const names = state.features.countries.map((place) => place.properties.name).sort((a, b) => a.localeCompare(b));
  ui.addOptions.innerHTML = names.map((name) => `<option value="${escapeHtml(name)}"></option>`).join("");
  ui.addCountry.disabled = false;
  ui.addForm.querySelector("#add-submit").disabled = false;
  ui.addCountry.addEventListener("input", () => {
    const place = countryByName(ui.addCountry.value);
    const who = whoOf(state.visits.get(place?.id));
    ui.addHint.classList.remove("error-hint");
    ui.addHint.textContent = place && who
      ? `Already on the list: ${who === "both" ? "visited together" : `visited by ${travelerNames[who]}`}.`
      : "";
  });
  ui.addForm.addEventListener("submit", addCountry);
}

async function addCountry(event) {
  event.preventDefault();
  const data = new FormData(ui.addForm);
  const place = countryByName(String(data.get("country") || ""));
  const button = ui.addForm.querySelector("#add-submit");
  if (button.disabled) return; // a save is already running (Enter pressed twice)
  ui.addHint.classList.remove("error-hint");
  if (!place) {
    ui.addHint.classList.add("error-hint");
    ui.addHint.textContent = "Pick a country from the list.";
    ui.addCountry.focus();
    return;
  }
  // Adding never takes anyone off a country: User 1 added to a User 2-only country makes it shared.
  const existing = state.visits.get(place.id);
  const chosen = travelersFor(String(data.get("who")));
  const visit = {
    user1: chosen.user1 || Boolean(existing?.user1),
    user2: chosen.user2 || Boolean(existing?.user2),
    visitedOn: data.get("visitedOn") || existing?.visitedOn || null,
    notes: existing?.notes || "",
  };
  button.disabled = true;
  ui.addHint.textContent = "Saving…";
  try {
    await putVisit(place.id, visit);
    const who = whoOf(visit);
    ui.addHint.textContent = `${place.properties.name} added ${who === "both" ? "for both of you" : `for ${travelerNames[who]}`}.`;
    ui.addCountry.value = "";
    ui.addForm.querySelector("#add-date").value = "";
    showStatus(`${place.properties.name} saved.`);
  } catch (error) {
    ui.addHint.classList.add("error-hint");
    ui.addHint.textContent = error.message;
    showStatus(`Could not add ${place.properties.name}: ${error.message}`, true);
  } finally {
    button.disabled = false;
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

async function renameTraveler(id, name) {
  const response = await fetchJson(`/api/travelers/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  applyNames(response.travelers);
  ui.addHint.textContent = "";
  renderStats();
  renderVisitedList();
  renderSearchResults();
  if (state.selected) openPlace(state.selected);
  showStatus(`Saved the name ${response.travelers[id]}.`);
}

function onTravelerCards(event) {
  const card = event.target.closest(".traveler-card");
  if (!card) return;
  const form = card.querySelector("[data-rename-form]");
  if (event.type === "click" && event.target.closest("[data-rename]")) {
    form.hidden = false;
    form.querySelector("input").select();
    return;
  }
  if (event.type === "click" && event.target.closest("[data-rename-cancel]")) {
    form.hidden = true;
    return;
  }
  if (event.type === "submit") {
    event.preventDefault();
    const input = form.querySelector("input");
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    renameTraveler(form.dataset.renameForm, input.value).catch((error) => {
      showStatus(`Could not rename: ${error.message}`, true);
      button.disabled = false;
      input.focus();
    });
  }
}

function formatDate(value) {
  if (!value) return "";
  return new Date(`${value}T00:00:00Z`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

function renderVisitedList() {
  const filter = state.visitedFilter;
  const rows = state.features.countries
    .map((place) => ({ place, visit: state.visits.get(place.id) }))
    .filter(({ visit }) => {
      const who = whoOf(visit);
      if (!who) return false;
      if (filter === "all") return true;
      if (filter === "both") return who === "both";
      return Boolean(visit[filter]);
    })
    .sort((a, b) => a.place.properties.name.localeCompare(b.place.properties.name));
  document.querySelectorAll("[data-visited]").forEach((button) => {
    const active = button.dataset.visited === filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  if (!rows.length) {
    ui.visitedList.innerHTML = `<li class="visited-empty">${filter === "all"
      ? "No countries yet. Add the first one with the form."
      : `No countries for ${filter === "both" ? "the two of you together" : escapeHtml(travelerNames[filter])} yet.`}</li>`;
    return;
  }
  ui.visitedList.innerHTML = rows.map(({ place, visit }) => {
    const who = whoOf(visit);
    const { name, continent } = place.properties;
    const date = formatDate(visit.visitedOn);
    return `<li class="visited-row" data-place="${escapeHtml(place.id)}">
      <span class="legend-dot ${who}-dot" aria-hidden="true"></span>
      <button type="button" class="visited-name" data-action="open" title="Show on the globe">
        <strong>${escapeHtml(name)}</strong><small>${escapeHtml(continent)}${date ? ` · ${escapeHtml(date)}` : ""}</small>
      </button>
      <label class="sr-only" for="who-${escapeHtml(place.id)}">Who visited ${escapeHtml(name)}</label>
      <select class="visited-who" id="who-${escapeHtml(place.id)}" data-action="who">
        ${["user1", "user2", "both"].map((value) => `<option value="${value}" ${value === who ? "selected" : ""}>${value === "both" ? "Both" : escapeHtml(travelerNames[value])}</option>`).join("")}
      </select>
      <button type="button" class="visited-remove" data-action="remove" aria-label="Remove ${escapeHtml(name)}" title="Remove">×</button>
    </li>`;
  }).join("");
}

async function onVisitedAction(event) {
  const row = event.target.closest(".visited-row");
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!row || !action) return;
  if (event.type === "click" && action === "who") return;
  const place = state.features.countries.find((item) => item.id === row.dataset.place);
  const visit = state.visits.get(place.id);
  if (action === "open") {
    if (state.layer !== "countries") document.querySelector('[data-layer="countries"]').click();
    openPlace(place);
    const [lng, lat] = centroid(place.geometry);
    state.globe?.pointOfView({ lat, lng, altitude: 1.6 }, 900);
    document.querySelector(".explorer").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  row.querySelectorAll("select, button").forEach((control) => { control.disabled = true; });
  try {
    if (action === "who") {
      await putVisit(place.id, { ...travelersFor(event.target.value), visitedOn: visit.visitedOn || null, notes: visit.notes || "" });
      showStatus(`${place.properties.name} updated.`);
    } else if (action === "remove") {
      if (!window.confirm(`Remove ${place.properties.name} from the list? Its date and notes are deleted too.`)) {
        row.querySelectorAll("select, button").forEach((control) => { control.disabled = false; });
        return;
      }
      await putVisit(place.id, { user1: false, user2: false, visitedOn: null, notes: "" });
      if (state.selected?.id === place.id) closePlace();
      showStatus(`${place.properties.name} removed.`);
    }
  } catch (error) {
    showStatus(`Could not update ${place.properties.name}: ${error.message}`, true);
    renderVisitedList();
  }
}

// Rough center of the largest ring, good enough to turn the globe toward a country.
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

document.querySelectorAll(".layer-button[data-layer]").forEach((button) => {
  button.addEventListener("click", async () => {
    const layer = button.dataset.layer;
    if (layer === state.layer) return;
    button.disabled = true;
    showStatus(layer === "regions" ? "Loading regional boundaries…" : "Loading countries…");
    try {
      if (!state.loadedLayers.has(layer)) {
        const topology = await fetchJson(`/data/${layer}.topojson`);
        state.features[layer] = feature(topology, topology.objects[layer]).features;
        state.loadedLayers.add(layer);
      }
      state.layer = layer;
      state.selected = null;
      closePlace();
      renderLayer();
      showStatus("");
    } catch (error) {
      showStatus(`Could not load this map layer: ${error.message}`, true);
    } finally {
      button.disabled = false;
    }
  });
});
ui.search.addEventListener("input", renderSearchResults);
ui.visitedList.addEventListener("click", onVisitedAction);
document.querySelector("#traveler-cards").addEventListener("click", onTravelerCards);
document.querySelector("#traveler-cards").addEventListener("submit", onTravelerCards);
ui.visitedList.addEventListener("change", onVisitedAction);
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
  if (event.key === "Escape" && state.selected) closePlace();
});

load();
