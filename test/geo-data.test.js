import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { geoArea } from "d3-geo";
import { feature } from "topojson-client";

const dataDirectory = new URL("../public/data/", import.meta.url);
const expectedContinents = new Set([
  "Africa",
  "Antarctica",
  "Asia",
  "Europe",
  "North America",
  "Oceania",
  "South America",
]);

test("ships valid offline country and Admin-1 topology with all continent lookups", async () => {
  const countriesText = await readFile(new URL("countries.topojson", dataDirectory), "utf8");
  const regionsText = await readFile(new URL("regions.topojson", dataDirectory), "utf8");
  const countries = JSON.parse(countriesText);
  const regions = JSON.parse(regionsText);
  const countryFeatures = feature(countries, countries.objects.countries).features;
  const regionFeatures = feature(regions, regions.objects.regions).features;
  const countryIds = new Set(countryFeatures.map((place) => place.id));

  assert.equal(countryFeatures.length, 258);
  assert.equal(regionFeatures.length, 4564);
  assert.equal(countryIds.size, countryFeatures.length);
  assert.equal(new Set(regionFeatures.map((place) => place.id)).size, regionFeatures.length);
  assert.ok(countryFeatures.every((place) => place.properties.kind === "country"));
  assert.ok(regionFeatures.every((place) => place.properties.kind === "region"));
  assert.ok(
    [...countryFeatures, ...regionFeatures].every((place) =>
      expectedContinents.has(place.properties.continent)
    )
  );
  assert.ok(regionFeatures.every((place) => countryIds.has(place.properties.countryId)));

  const london = regionFeatures.filter((place) => place.properties.name === "London" && place.properties.countryId === "country:GBR");
  assert.equal(london.length, 1);
  // Greater London is about 1,570 km2 (Earth radius 6,371 km); simplified borders shift it a little.
  const area = geoArea(london[0]) * 6371 ** 2;
  assert.ok(area > 1400 && area < 1750, `London covers ${area} km2`);
  const british = regionFeatures.filter((place) => place.properties.countryId === "country:GBR").map((place) => place.properties.name);
  assert.ok(british.includes("Derry"));
  assert.ok(!british.includes("Camden") && !british.includes("City"));

  // globe.gl draws through d3-geo: a wrongly wound ring turns a country into "the whole
  // sphere minus the country", which hides the globe and freezes the page.
  const inverted = [...countryFeatures, ...regionFeatures].filter(
    (place) => place.geometry && geoArea(place) > 2 * Math.PI
  );
  assert.deepEqual(inverted.map((place) => place.properties.name), []);

  for (const [name, topologyText] of [
    ["countries", countriesText],
    ["regions", regionsText],
  ]) {
    const compressed = await readFile(new URL(`${name}.topojson.gz`, dataDirectory));
    assert.equal(gunzipSync(compressed).toString("utf8"), topologyText);
  }
});
