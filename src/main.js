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
};

const state = {
  layer: "countries",
  features: { countries: [], regions: [] },
  loadedLayers: new Set(),
  visits: new Map(),
  selected: null,
  stats: null,
  globe: null,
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
    const [countriesTopology, visitData, stats, globeModule, threeModule] = await Promise.all([
      fetchJson("/data/countries.topojson"),
      fetchJson("/api/visits"),
      fetchJson("/api/stats?user=combined"),
      import("globe.gl"),
      import("three"),
    ]);

    state.globeFactory = globeModule.default;
    state.globeMaterial = threeModule.MeshPhongMaterial;
    state.features.countries = feature(countriesTopology, countriesTopology.objects.countries).features;
    state.loadedLayers.add("countries");
    state.visits = new Map(visitData.visits.map((visit) => [visit.id, visit]));
    state.stats = stats;
    initializeGlobe();
    renderStats();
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
      const names = [visit?.user1 && "User 1", visit?.user2 && "User 2"].filter(Boolean);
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
  document.querySelectorAll(".layer-button").forEach((button) => {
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
    const name = user === "user1" ? "User 1" : "User 2";
    const userColor = user === "user1" ? "user1" : "user2";
    return `
      <article class="traveler-card ${userColor}-card">
        <div class="traveler-card-top">
          <span class="traveler-avatar ${userColor}-avatar">${name[0]}</span>
          <div><h3>${name}</h3><span class="traveler-caption">traveler</span></div>
          <span class="traveler-percent">${person.countriesPercent}%</span>
        </div>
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
            <span class="check-mark"></span><span>User 1</span>
          </label>
          <label class="traveler-check user2-check">
            <input name="user2" type="checkbox" ${visit?.user2 ? "checked" : ""} />
            <span class="check-mark"></span><span>User 2</span>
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
    const response = await fetchJson(`/api/visits/${encodeURIComponent(place.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user1: data.has("user1"),
        user2: data.has("user2"),
        visitedOn: data.get("visitedOn") || null,
        notes: data.get("notes") || "",
      }),
    });
    state.visits = new Map(response.visits.map((visit) => [visit.id, visit]));
    state.stats = await fetchJson(`/api/stats?user=${ui.statsUser.value}`);
    renderStats();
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

document.querySelectorAll(".layer-button").forEach((button) => {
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
