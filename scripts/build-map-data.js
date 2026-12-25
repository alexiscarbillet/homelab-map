import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { geoArea } from "d3-geo";
import { merge } from "topojson-client";
import { topology } from "topojson-server";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirectory = path.join(root, "data", "source");
const generatedDirectory = path.join(root, "data", "generated");
const publicDirectory = path.join(root, "public", "data");
const mapshaper = path.join(root, "node_modules", "mapshaper", "bin", "mapshaper");
const countriesArchive = path.join(sourceDirectory, "ne_10m_admin_0_countries.zip");
const regionsArchive = path.join(sourceDirectory, "ne_10m_admin_1_states_provinces.zip");

const sources = [
  {
    file: countriesArchive,
    url: "https://naturalearth.s3.amazonaws.com/10m_cultural/ne_10m_admin_0_countries.zip",
    sha256: "CE1AC7036499A0EDD641FBC093CD209A98F96A49D2ECA8480AAACAD35138A7F6",
  },
  {
    file: regionsArchive,
    url: "https://naturalearth.s3.amazonaws.com/10m_cultural/ne_10m_admin_1_states_provinces.zip",
    sha256: "EFC59726337323058F9446210ADC96673179CD344E053666EE3D28CB58BA2B05",
  },
];

const continents = new Set([
  "Africa",
  "Antarctica",
  "Asia",
  "Europe",
  "North America",
  "Oceania",
  "South America",
]);

const isolatedIslandContinents = new Map([
  ["ATF", "Antarctica"],
  ["SYC", "Africa"],
  ["HMD", "Antarctica"],
  ["SHN", "Africa"],
  ["MUS", "Africa"],
  ["IOT", "Africa"],
  ["MDV", "Asia"],
  ["SGS", "South America"],
  ["CLP", "North America"],
]);

async function ensureSource({ file, url }) {
  try {
    await readFile(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
    }
    await writeFile(file, Buffer.from(await response.arrayBuffer()));
  }
}

async function verifySource({ file, sha256 }) {
  const contents = await readFile(file);
  const actual = createHash("sha256").update(contents).digest("hex").toUpperCase();
  if (actual !== sha256) {
    throw new Error(`Natural Earth source checksum mismatch for ${path.basename(file)}.`);
  }
}

// Detail kept from the Natural Earth 10m sources. The globe triangulates every polygon on the
// browser's main thread (three-conic-polygon-geometry). With correct winding, building the
// layer takes ~5.4 s (countries) / ~6.3 s (regions) of desktop CPU at 12%, ~1.4 s / ~2.0 s at
// 4%/3% (2026-12-05); phones are slower. keep-shapes stops small places from disappearing.
const SIMPLIFY = {
  countries: process.env.MAP_SIMPLIFY_COUNTRIES || "4%",
  regions: process.env.MAP_SIMPLIFY_REGIONS || "3%",
};

async function convertArchive(archive, layer, fields, output, simplifyPercent) {
  execFileSync(
    process.execPath,
    [
      mapshaper,
      "-i",
      archive,
      "-target",
      layer,
      "-simplify",
      simplifyPercent,
      "keep-shapes",
      "-filter-fields",
      fields.join(","),
      "-o",
      "format=geojson",
      output,
    ],
    { cwd: root, stdio: "inherit" }
  );
  return JSON.parse(await readFile(output, "utf8"));
}

// d3-geo (and so globe.gl) treats a polygon whose exterior ring runs counter-clockwise as
// "the whole sphere except this shape". mapshaper's GeoJSON output uses that (RFC 7946)
// winding, so every country became a sphere-sized polygon: the globe hid under them and
// triangulating them froze the browser. Reverse any polygon d3 reads as larger than a
// hemisphere; reversing all of its rings keeps holes consistent.
function rewindForD3(geometry) {
  if (!geometry) return geometry;
  const fix = (rings) =>
    geoArea({ type: "Polygon", coordinates: rings }) > 2 * Math.PI ? rings.map((ring) => [...ring].reverse()) : rings;
  if (geometry.type === "Polygon") return { ...geometry, coordinates: fix(geometry.coordinates) };
  if (geometry.type === "MultiPolygon") return { ...geometry, coordinates: geometry.coordinates.map(fix) };
  return geometry;
}

// Natural Earth has no London, only its 32 boroughs and the City. Show them as one region.
// Derry is typed "London Borough (city)" in the source, but is in Northern Ireland.
function mergeLondon(regions) {
  const isLondon = ({ properties: { countryId, code, type } }) =>
    countryId === "country:GBR" && code !== "GB-DRY" && (code === "GB-LND" || type.startsWith("London Borough"));
  const parts = regions.filter(isLondon);
  if (parts.length !== 33) throw new Error(`Expected 33 parts of London, found ${parts.length}.`);
  const shapes = topology({ parts: { type: "FeatureCollection", features: parts } });
  const id = "region:GBR-London";
  const london = {
    type: "Feature",
    id,
    geometry: rewindForD3(merge(shapes, shapes.objects.parts.geometries)),
    properties: { ...parts[0].properties, id, name: "London", code: "", type: "City" },
  };
  return {
    regions: [...regions.filter((item) => !isLondon(item)), london],
    // The server moves visits saved on these places to the merged one.
    replaces: new Map([[id, parts.map((item) => item.id)]]),
  };
}

function assertUnique(ids, kind) {
  const found = new Set();
  for (const id of ids) {
    if (!id || found.has(id)) {
      throw new Error(`Natural Earth contains a missing or duplicate ${kind} ID: ${id}`);
    }
    found.add(id);
  }
}

await mkdir(sourceDirectory, { recursive: true });
await mkdir(generatedDirectory, { recursive: true });
await mkdir(publicDirectory, { recursive: true });
await Promise.all(sources.map(ensureSource));
await Promise.all(sources.map(verifySource));

const countriesCollection = await convertArchive(
  countriesArchive,
  "ne_10m_admin_0_countries",
  ["ADM0_A3", "NAME", "CONTINENT", "ISO_A3", "NE_ID"],
  path.join(generatedDirectory, "countries.geojson"),
  SIMPLIFY.countries
);
const countryByCode = new Map();
const countries = countriesCollection.features.map((item) => {
  const properties = item.properties;
  const id = `country:${properties.ADM0_A3}`;
  const continent = isolatedIslandContinents.get(properties.ADM0_A3) || properties.CONTINENT;
  if (!continents.has(continent)) {
    throw new Error(`Unknown continent for ${properties.NAME}: ${properties.CONTINENT}`);
  }
  countryByCode.set(properties.ADM0_A3, { ...properties, CONTINENT: continent });
  return {
    ...item,
    geometry: rewindForD3(item.geometry),
    id,
    properties: {
      id,
      kind: "country",
      name: properties.NAME,
      code: properties.ISO_A3,
      continent,
    },
  };
});
assertUnique(countries.map((item) => item.id), "country");

const regionsCollection = await convertArchive(
  regionsArchive,
  "ne_10m_admin_1_states_provinces",
  ["adm0_a3", "admin", "name", "iso_3166_2", "adm1_code", "ne_id", "type_en"],
  path.join(generatedDirectory, "regions.geojson"),
  SIMPLIFY.regions
);
const sourceRegions = regionsCollection.features.map((item) => {
  const properties = item.properties;
  const country = countryByCode.get(properties.adm0_a3);
  if (!country) {
    throw new Error(`No Natural Earth country matches region ${properties.name}: ${properties.adm0_a3}`);
  }
  const id = `region:${properties.adm1_code || properties.ne_id}`;
  return {
    ...item,
    geometry: rewindForD3(item.geometry),
    id,
    properties: {
      id,
      kind: "region",
      name: properties.name || properties.name_en || properties.adm1_code,
      code: properties.iso_3166_2 || "",
      countryId: `country:${properties.adm0_a3}`,
      countryName: country.NAME,
      continent: country.CONTINENT,
      type: properties.type_en || "",
    },
  };
});
assertUnique(sourceRegions.map((item) => item.id), "Admin-1 region");
const { regions, replaces } = mergeLondon(sourceRegions);
assertUnique(regions.map((item) => item.id), "region");

const catalog = [
  ...countries.map(({ properties }) => ({ ...properties, kind: "country" })),
  ...regions.map(({ id, properties }) => ({
    ...properties,
    kind: "region",
    ...(replaces.has(id) && { replaces: replaces.get(id) }),
  })),
];
const countryTopology = topology({
  countries: { type: "FeatureCollection", features: countries },
});
const regionTopology = topology({
  regions: { type: "FeatureCollection", features: regions },
});

for (const [name, data] of [
  ["countries", countryTopology],
  ["regions", regionTopology],
]) {
  const contents = Buffer.from(JSON.stringify(data));
  await writeFile(path.join(publicDirectory, `${name}.topojson`), contents);
  await writeFile(path.join(publicDirectory, `${name}.topojson.gz`), gzipSync(contents, { level: 9 }));
}
await writeFile(path.join(root, "data", "catalog.json"), `${JSON.stringify(catalog)}\n`);

console.log(
  JSON.stringify(
    {
      dataVersion: "Natural Earth 5.1.1",
      countries: countries.length,
      regions: regions.length,
      topologyBytes: {
        countries: Buffer.byteLength(JSON.stringify(countryTopology)),
        regions: Buffer.byteLength(JSON.stringify(regionTopology)),
      },
    },
    null,
    2
  )
);
