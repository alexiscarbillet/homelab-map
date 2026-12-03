import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import test from "node:test";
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
  assert.equal(regionFeatures.length, 4596);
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

  for (const [name, topologyText] of [
    ["countries", countriesText],
    ["regions", regionsText],
  ]) {
    const compressed = await readFile(new URL(`${name}.topojson.gz`, dataDirectory));
    assert.equal(gunzipSync(compressed).toString("utf8"), topologyText);
  }
});
