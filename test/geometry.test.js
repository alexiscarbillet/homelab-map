import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { feature } from "topojson-client";
import { findRegion } from "../src/geometry.js";

test("finds the region under a point on the globe", () => {
  const topology = JSON.parse(readFileSync(new URL("../public/data/regions.topojson", import.meta.url), "utf8"));
  const regions = feature(topology, topology.objects.regions).features;
  const at = (lng, lat) => {
    const place = findRegion(regions, lng, lat);
    return place && `${place.properties.name}, ${place.properties.countryName}`;
  };
  assert.equal(at(-119.5, 37), "California, United States of America");
  assert.equal(at(-78, 48.5), "Québec, Canada");
  assert.equal(at(-155.5, 19.6), "Hawaii, United States of America", "islands belong to their region");
  assert.equal(at(13.4, 52.52), "Berlin, Germany", "a hole in Brandenburg");
  assert.equal(at(13.4, 51.9), "Brandenburg, Germany");
  assert.equal(at(-30, 40), null, "open ocean");
});
