import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp, createMetrics, createMetricsHandler } from "../src/app.js";
import { createDatabase } from "../src/database.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob" }) {
  const directory = mkdtempSync(path.join(tmpdir(), "homelab-map-identity-"));
  const databasePath = path.join(directory, "map.db");
  const database = createDatabase(databasePath);
  const metrics = createMetrics();
  // Registered first, so it runs after the server hooks below have closed the servers.
  t.after(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const baseUrl = await listen(createServer(createApp({ database, databasePath, env, metrics })), t);
  return { baseUrl, database, databasePath, metrics };
}

async function call(baseUrl, pathname, options = {}, identity = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...identity },
  });
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text;
  return { status: response.status, body };
}

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
  assert.equal(identityFromRequest(req(undefined), { ...env, DEV_IDENTITY: "admin:alice" }), null);
});

test("keeps the atlas to personal certificates and counts refusals", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const health = await call(baseUrl, "/healthz");
  const anonymous = await call(baseUrl, "/api/visits");
  const device = await call(baseUrl, "/api/stats", {}, {
    "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"'),
  });
  const write = await call(baseUrl, "/api/visits/country%3ABRA", {
    method: "PUT",
    body: JSON.stringify({ user1: true, user2: false }),
  });
  const me = await call(baseUrl, "/api/me", {}, as("alice", "admin"));
  const metrics = await call(baseUrl, "/metrics");

  assert.equal(health.status, 200);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.body.error, /certificate/);
  assert.equal(device.status, 401);
  assert.equal(write.status, 401);
  assert.deepEqual(me.body, { user: { username: "alice", role: "admin" }, traveler: "user1" });
  assert.match(metrics.body,
    /homelab_authz_denied_total\{reason="unauthenticated",action="map\.api",user="",role=""\} 3/);
});

test("each traveler changes their own and the shared visits, never the other's", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const put = (region, body, identity) => call(baseUrl, `/api/visits/region%3A${region}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }, identity);
  const alice = as("alice", "admin");
  const bob = as("bob");
  const status = async (...args) => (await put(...args)).status;

  // alice's own place: bob joins and leaves it, but changes nothing else. Being admin changes nothing.
  assert.equal(await status("BRA-612", { user1: true, user2: false, notes: "Rio" }, alice), 200);
  assert.equal(await status("BRA-612", { user1: false, user2: false }, bob), 403);
  assert.equal(await status("BRA-612", { user1: true, user2: true, notes: "Mine now" }, bob), 403);
  assert.equal(await status("BRA-612", { user1: true, user2: true, notes: "Rio" }, bob), 200);
  assert.equal(await status("BRA-612", { user1: false, user2: true, notes: "Rio" }, bob), 403);
  assert.equal(await status("BRA-612", { user1: true, user2: false, notes: "Rio" }, bob), 200);

  // bob's own place.
  assert.equal(await status("BRA-670", { user1: false, user2: true }, alice), 403);
  assert.equal(await status("BRA-670", { user1: false, user2: true }, bob), 200);
  assert.equal(await status("BRA-670", { user1: false, user2: false }, alice), 403);

  // A place added for both: either one changes or removes it.
  assert.equal(await status("ARG-1309", { user1: true, user2: true }, alice), 200);
  assert.equal(await status("ARG-1309", { user1: true, user2: true, notes: "Together" }, bob), 200);
  assert.equal(await status("ARG-1309", { user1: false, user2: false }, alice), 200);

  // Somebody who is not a traveler only looks.
  const carol = as("carol", "admin");
  assert.equal((await call(baseUrl, "/api/me", {}, carol)).body.traveler, null);
  assert.equal(await status("ARG-1309", { user1: true, user2: true }, carol), 403);

  const rename = (id, identity) => call(baseUrl, `/api/travelers/${id}`, {
    method: "PUT",
    body: JSON.stringify({ name: "Bob" }),
  }, identity);
  assert.equal((await rename("user2", alice)).status, 403);
  assert.equal((await rename("user2", bob)).body.travelers.user2, "Bob");

  const visits = await call(baseUrl, "/api/visits", {}, bob);
  assert.deepEqual(visits.body.visits.map(({ id, user1, user2, notes, owner }) => ({ id, user1, user2, notes, owner })), [
    { id: "region:BRA-612", user1: 1, user2: 0, notes: "Rio", owner: "user1" },
    { id: "region:BRA-670", user1: 0, user2: 1, notes: "", owner: "user2" },
  ]);
  const metrics = await call(baseUrl, "/metrics");
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="forbidden",action="visit\.write",user="bob",role="member"\} 3/);
  assert.match(metrics.body, /action="traveler\.rename",user="alice",role="admin"\} 1/);
});

test("with METRICS_PORT, /metrics is only on the metrics server and keeps the app's counters", async (t) => {
  const { baseUrl, database, databasePath, metrics } = await startApp(t,
    { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createServer(createMetricsHandler({ database, databasePath, metrics })), t);
  await call(baseUrl, "/api/stats", {}, as("bob"));
  const onApp = await call(baseUrl, "/metrics");
  const onMetrics = await call(metricsUrl, "/metrics");
  const otherPath = await call(metricsUrl, "/api/stats", {}, as("bob"));

  assert.equal(onApp.status, 404);
  assert.equal(onMetrics.status, 200);
  assert.match(onMetrics.body, /homelab_map_db_up 1/);
  assert.match(onMetrics.body, /homelab_map_http_requests_total\{method="GET",route="\/api\/stats",status="200"\} 1/);
  assert.equal(otherPath.status, 404);
});
