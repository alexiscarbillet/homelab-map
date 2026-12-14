import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { createApp } from "../src/app.js";
import { createDatabase } from "../src/database.js";

let server;
let database;
let baseUrl;
let directory;

before(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "homelab-map-api-"));
  const databasePath = path.join(directory, "map.db");
  database = createDatabase(databasePath);
  // Signed in as a member through DEV_IDENTITY (honoured only without IDENTITY_REQUIRED);
  // certificate handling itself is covered in identity.test.js.
  server = createServer(createApp({ database, databasePath, env: { DEV_IDENTITY: "member:alice", PEOPLE: "alice,bob" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

test("reports health and accurate empty traveler statistics", async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const response = await fetch(`${baseUrl}/api/stats?user=user1`);
  const stats = await response.json();
  assert.equal(response.status, 200);
  assert.equal(stats.selectedUser, "user1");
  assert.equal(stats.totals.countries, 258);
  assert.equal(stats.totals.regions, 4596);
  assert.equal(stats.travelers.user1.countriesPercent, 0);
});

test("logs requests, but not successful monitoring checks", async () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await fetch(`${baseUrl}/healthz`).then((response) => response.text());
    await fetch(`${baseUrl}/api/stats`, { headers: { "User-Agent": "Blackbox-Exporter/0.29.1" } }).then((response) => response.text());
    await fetch(`${baseUrl}/api/travelers`).then((response) => response.text());
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    console.log = original;
  }
  const routes = lines.filter((line) => line.includes('"http_request"')).map((line) => JSON.parse(line).route);
  assert.deepEqual(routes, ["/api/travelers"]);
});

test("validates and stores individual and shared visits with optional trip details", async () => {
  const countryResponse = await fetch(`${baseUrl}/api/visits/region%3ABRA-612`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user1: true,
      user2: false,
      visitedOn: "2024-06-11",
      notes: "First trip",
    }),
  });
  assert.equal(countryResponse.status, 200);

  const regionResponse = await fetch(`${baseUrl}/api/visits/region%3AARG-1309`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: true, user2: true }),
  });
  assert.equal(regionResponse.status, 200);

  const visits = await fetch(`${baseUrl}/api/visits`).then((response) => response.json());
  assert.deepEqual(
    visits.visits.map(({ id, user1, user2 }) => ({ id, user1, user2 })),
    [
      { id: "region:ARG-1309", user1: 1, user2: 1 },
      { id: "region:BRA-612", user1: 1, user2: 0 },
    ]
  );
  assert.equal(visits.visits[1].visitedOn, "2024-06-11");
  assert.equal(visits.visits[1].notes, "First trip");

  const stats = await fetch(`${baseUrl}/api/stats?user=combined`).then((response) => response.json());
  assert.equal(stats.travelers.user1.countries, 2);
  assert.equal(stats.travelers.user1.solo.countries, 1);
  assert.equal(stats.travelers.user2.regions, 1);
  assert.equal(stats.travelers.both.regions, 1);
  assert.equal(stats.travelers.combined.countriesPercent, 0.8);
});

test("rejects malformed or unsupported visit updates and unknown places", async () => {
  const invalidDate = await fetch(`${baseUrl}/api/visits/region%3ABRA-612`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: true, user2: false, visitedOn: "2024-02-31" }),
  });
  assert.equal(invalidDate.status, 400);

  const wrongContentType = await fetch(`${baseUrl}/api/visits/region%3ABRA-612`, {
    method: "PUT",
    headers: { "Content-Type": "text/plain" },
    body: "{}",
  });
  assert.equal(wrongContentType.status, 415);

  const unknownPlace = await fetch(`${baseUrl}/api/visits/country%3AUNKNOWN`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: true, user2: false }),
  });
  assert.equal(unknownPlace.status, 404);

  const unknownUser = await fetch(`${baseUrl}/api/stats?user=guest`);
  assert.equal(unknownUser.status, 400);
});

test("clears unvisited places and exports database, domain, and HTTP metrics", async () => {
  const clearResponse = await fetch(`${baseUrl}/api/visits/region%3ABRA-612`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: false, user2: false }),
  });
  assert.equal(clearResponse.status, 200);
  const visits = await clearResponse.json();
  assert.equal(visits.visits.some((visit) => visit.id === "region:BRA-612"), false);

  const metricsResponse = await fetch(`${baseUrl}/metrics`);
  const metrics = await metricsResponse.text();
  assert.equal(metricsResponse.status, 200);
  assert.match(metrics, /homelab_map_db_up 1/);
  assert.match(metrics, /homelab_map_db_size_bytes [1-9]\d*/);
  assert.match(metrics, /homelab_map_visited_countries_total\{user="user1",continent="South America"\} 1/);
  assert.match(metrics, /homelab_map_visited_regions_total\{user="both",continent="South America"\} 1/);
  assert.match(metrics, /homelab_map_http_requests_total\{method="PUT",route="\/api\/visits\/:id",status="200"\} 3/);
  assert.match(metrics, /homelab_map_http_request_duration_seconds_count/);
  assert.match(metrics, /homelab_map_http_errors_total\{route="\/api\/visits\/:id",status="400"\} 1/);
});

test("refuses a new whole-country mark but lets an old one be removed", async () => {
  const put = (body) => fetch(`${baseUrl}/api/visits/country%3ABRA`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const refused = await put({ user1: true, user2: false });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /regions/);

  database.prepare("INSERT INTO visits (place_id, user1, user2, owner) VALUES ('country:BRA', 1, 0, 'user1')").run();
  const removed = await put({ user1: false, user2: false });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).visits.some((visit) => visit.id === "country:BRA"), false);
});

test("creates the two travelers with default names and lets them be renamed", async () => {
  const initial = await fetch(`${baseUrl}/api/travelers`).then((response) => response.json());
  assert.deepEqual(initial.travelers, { user1: "User 1", user2: "User 2" });

  const renamed = await fetch(`${baseUrl}/api/travelers/user1`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "  Sam   Lee " }),
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual((await renamed.json()).travelers, { user1: "Sam Lee", user2: "User 2" });

  for (const name of ["", "   ", "x".repeat(41), "<b>", 7]) {
    const rejected = await fetch(`${baseUrl}/api/travelers/user1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    assert.equal(rejected.status, 400, `name ${JSON.stringify(name)} should be rejected`);
  }
  const unknown = await fetch(`${baseUrl}/api/travelers/user3`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Guest" }),
  });
  assert.equal(unknown.status, 404);
  const after = await fetch(`${baseUrl}/api/travelers`).then((response) => response.json());
  assert.equal(after.travelers.user1, "Sam Lee");
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const local = createServer(createApp({ database, staticDirectory: path.resolve("public"), env: {} }));
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { local.close(resolve); local.closeAllConnections(); }));
  const base = `http://127.0.0.1:${local.address().port}`;
  const page = readFileSync("index.html", "utf8");
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const file of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${file}`);
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, file);
    await response.arrayBuffer();
  }
});
