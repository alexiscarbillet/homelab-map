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

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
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
  assert.deepEqual(me.body, { user: { username: "alice", role: "admin" } });
  assert.match(metrics.body,
    /homelab_authz_denied_total\{reason="unauthenticated",action="map\.api",user="",role=""\} 3/);
});

test("admin and member share one atlas with the same rights", async (t) => {
  const { baseUrl } = await startApp(t);
  const byAdmin = await call(baseUrl, "/api/visits/country%3ABRA", {
    method: "PUT",
    body: JSON.stringify({ user1: true, user2: false }),
  }, as("alice", "admin"));
  const byMember = await call(baseUrl, "/api/visits/country%3ABRA", {
    method: "PUT",
    body: JSON.stringify({ user1: true, user2: true, notes: "Together" }),
  }, as("bob"));
  const rename = await call(baseUrl, "/api/travelers/user2", {
    method: "PUT",
    body: JSON.stringify({ name: "Bob" }),
  }, as("bob"));
  const visits = await call(baseUrl, "/api/visits", {}, as("alice", "admin"));

  assert.equal(byAdmin.status, 200);
  assert.equal(byMember.status, 200);
  assert.equal(rename.status, 200);
  assert.equal(rename.body.travelers.user2, "Bob");
  assert.deepEqual(visits.body.visits.map(({ id, user1, user2, notes }) => ({ id, user1, user2, notes })),
    [{ id: "country:BRA", user1: 1, user2: 1, notes: "Together" }]);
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
