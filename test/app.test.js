import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  server = createServer(createApp({ database, databasePath, env: { DEV_IDENTITY: "member:bob" } }));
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

test("validates and stores individual and shared visits with optional trip details", async () => {
  const countryResponse = await fetch(`${baseUrl}/api/visits/country%3ABRA`, {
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
      { id: "country:BRA", user1: 1, user2: 0 },
      { id: "region:ARG-1309", user1: 1, user2: 1 },
    ]
  );
  assert.equal(visits.visits[0].visitedOn, "2024-06-11");
  assert.equal(visits.visits[0].notes, "First trip");

  const stats = await fetch(`${baseUrl}/api/stats?user=combined`).then((response) => response.json());
  assert.equal(stats.travelers.user1.countries, 1);
  assert.equal(stats.travelers.user1.solo.countries, 1);
  assert.equal(stats.travelers.user2.regions, 1);
  assert.equal(stats.travelers.both.regions, 1);
  assert.equal(stats.travelers.combined.countriesPercent, 0.4);
});

test("rejects malformed or unsupported visit updates and unknown places", async () => {
  const invalidDate = await fetch(`${baseUrl}/api/visits/country%3ABRA`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: true, user2: false, visitedOn: "2024-02-31" }),
  });
  assert.equal(invalidDate.status, 400);

  const wrongContentType = await fetch(`${baseUrl}/api/visits/country%3ABRA`, {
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
  const clearResponse = await fetch(`${baseUrl}/api/visits/country%3ABRA`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user1: false, user2: false }),
  });
  assert.equal(clearResponse.status, 200);
  const visits = await clearResponse.json();
  assert.equal(visits.visits.some((visit) => visit.id === "country:BRA"), false);

  const metricsResponse = await fetch(`${baseUrl}/metrics`);
  const metrics = await metricsResponse.text();
  assert.equal(metricsResponse.status, 200);
  assert.match(metrics, /homelab_map_db_up 1/);
  assert.match(metrics, /homelab_map_db_size_bytes [1-9]\d*/);
  assert.match(metrics, /homelab_map_visited_countries_total\{user="user1",continent="South America"\} 0/);
  assert.match(metrics, /homelab_map_visited_regions_total\{user="both",continent="South America"\} 1/);
  assert.match(metrics, /homelab_map_http_requests_total\{method="PUT",route="\/api\/visits\/:id",status="200"\} 3/);
  assert.match(metrics, /homelab_map_http_request_duration_seconds_count/);
  assert.match(metrics, /homelab_map_http_errors_total\{route="\/api\/visits\/:id",status="400"\} 1/);
});

test("creates the two travelers with default names and lets them be renamed", async () => {
  const initial = await fetch(`${baseUrl}/api/travelers`).then((response) => response.json());
  assert.deepEqual(initial.travelers, { user1: "User 1", user2: "User 2" });

  const renamed = await fetch(`${baseUrl}/api/travelers/user2`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "  Sam   Lee " }),
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual((await renamed.json()).travelers, { user1: "User 1", user2: "Sam Lee" });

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
  assert.equal(after.travelers.user1, "User 1");
});
