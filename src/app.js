import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_NAME_LENGTH, TRAVELERS, getStats, getTravelers, getVisits, renameTraveler } from "./database.js";
import { ownerAfter, whyRefused } from "./permissions.js";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultStaticDirectory = existsSync(path.join(root, "dist"))
  ? path.join(root, "dist")
  : path.join(root, "public");
const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const allowedStatsUsers = new Set(["user1", "user2", "both", "combined"]);

export function createApp({
  database,
  databasePath = process.env.DB_PATH || "./data/map.db",
  staticDirectory = defaultStaticDirectory,
  env = process.env,
  metrics = createMetrics(),
}) {
  if (!database) throw new Error("A SQLite database instance is required.");

  const separateMetrics = Boolean(env.METRICS_PORT);

  return async function handleRequest(request, response) {
    const started = process.hrtime.bigint();
    const url = new URL(request.url, "http://localhost");
    const route = metricRoute(request.method, url.pathname);
    let recorded = false;

    // Scripts only from this origin. Styles also allow inline: globe.gl injects <style> elements
    // and the page sets style="" attributes (progress bars, marker colours).
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
        "connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; " +
        "frame-ancestors 'none'"
    );
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Cache-Control", "no-store");
    response.once("finish", recordRequest);
    response.once("close", recordRequest);

    try {
      await routeRequest(request, response, url, {
        database,
        databasePath,
        metrics,
        staticDirectory,
        env,
        separateMetrics,
      });
    } catch (error) {
      const status = error.statusCode || 500;
      if (!response.headersSent) {
        sendJson(response, status, { error: status === 500 ? "Internal server error" : error.message });
      } else {
        response.destroy(error);
      }
      log({
        level: "error",
        event: "request_failed",
        method: request.method,
        route,
        status,
        message: error.message,
      });
    }

    function recordDuration(map, key, seconds) {
      let entry = map.get(key);
      if (!entry) {
        entry = { count: 0, sum: 0, buckets: new Array(durationBuckets.length).fill(0) };
        map.set(key, entry);
      }
      entry.count += 1;
      entry.sum += seconds;
      for (let index = 0; index < durationBuckets.length; index += 1) {
        if (seconds <= durationBuckets[index]) entry.buckets[index] += 1;
      }
    }

    function recordRequest() {
      if (recorded) return;
      recorded = true;
      const status = response.statusCode || 500;
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      increment(metrics.requests, `${request.method}|${route}|${status}`);
      if (status >= 400) increment(metrics.errors, `${route}|${status}`);
      recordDuration(metrics.durations, `${request.method}|${route}`, seconds);
      // Successful health checks, scrapes and monitoring checks are only counted, not logged.
      const monitoring = route === "/healthz" || route === "/metrics" || /^Blackbox-Exporter\//.test(request.headers["user-agent"] ?? "");
      if (monitoring && status < 400) return;
      log({
        level: status >= 500 ? "error" : "info",
        event: "http_request",
        method: request.method,
        route,
        status,
        durationMs: Math.round(seconds * 1000 * 100) / 100,
      });
    }

  };
}

// HTTP counters shared by the app handler and the metrics handler.
export function createMetrics() {
  return { requests: new Map(), errors: new Map(), durations: new Map() };
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the user port can stay reachable
// from Traefik only. Pass the same `metrics` object as the app's.
export function createMetricsHandler({ database, databasePath, metrics }) {
  return function handleMetrics(request, response) {
    const { pathname } = new URL(request.url, "http://localhost");
    if (request.method === "GET" && pathname === "/metrics") {
      response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      response.end(getPrometheusMetrics(database, databasePath, metrics));
      return;
    }
    sendJson(response, 404, { error: "Not found." });
  };
}

// Certificate sign-in (src/identity.js, homelab-docs app-identity.md): one shared household
// atlas. Every personal certificate can read it. PEOPLE links certificate names to the travelers
// ("alice,bob": alice is user1, bob is user2): each changes their own visits and name
// (permissions.js), the admin included. Device certificates and no certificate get 401.
function requireIdentity(request, env, action, pathname) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({ reason: "unauthenticated", action, path: pathname });
    throw httpError(401, "Open this page with your personal lab certificate.");
  }
  return identity;
}

function travelerOf(identity, env) {
  const index = (env.PEOPLE ?? "").split(",").map((name) => name.trim()).indexOf(identity.user);
  return TRAVELERS[index] ?? null;
}

function refuse(identity, action, pathname, message) {
  recordDenied({ reason: "forbidden", action, identity, path: pathname });
  throw httpError(403, message);
}

async function routeRequest(request, response, url, { database, databasePath, metrics, staticDirectory, env, separateMetrics }) {
  if (request.method === "GET" && url.pathname === "/healthz") {
    database.prepare("SELECT 1").get();
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (url.pathname === "/metrics") {
    // With METRICS_PORT the metrics live on their own port; answer 404 here rather than letting the
    // static fallback serve index.html.
    if (separateMetrics) throw httpError(404, "Not found.");
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      response.end(getPrometheusMetrics(database, databasePath, metrics));
      return;
    }
  }

  let identity = null;
  let me = null;
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    const action = url.pathname === "/api/me" ? "me.read" : "map.api";
    identity = requireIdentity(request, env, action, url.pathname);
    me = travelerOf(identity, env);
    if (request.method === "GET" && url.pathname === "/api/me") {
      sendJson(response, 200, { user: { username: identity.user, role: identity.role }, traveler: me });
      return;
    }
  }

  if (request.method === "GET" && url.pathname === "/api/visits") {
    sendJson(response, 200, { visits: getVisits(database) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/travelers") {
    sendJson(response, 200, { travelers: getTravelers(database) });
    return;
  }

  const travelerMatch = url.pathname.match(/^\/api\/travelers\/([^/]+)$/);
  if (travelerMatch && request.method === "PUT") {
    const id = travelerMatch[1];
    if (!TRAVELERS.includes(id)) throw httpError(404, "Traveler not found.");
    if (id !== me) refuse(identity, "traveler.rename", url.pathname, "You can only change your own name.");
    const name = validateName((await readJson(request))?.name);
    sendJson(response, 200, { travelers: renameTraveler(database, id, name) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/stats") {
    const selectedUser = url.searchParams.get("user") || "combined";
    if (!allowedStatsUsers.has(selectedUser)) {
      throw httpError(400, "user must be user1, user2, both, or combined.");
    }
    sendJson(response, 200, getStats(database, selectedUser));
    return;
  }

  const visitMatch = url.pathname.match(/^\/api\/visits\/([^/]+)$/);
  if (visitMatch && request.method === "PUT") {
    const placeId = decodeURIComponent(visitMatch[1]);
    const place = database.prepare(`
      SELECT p.kind, v.user1, v.user2, v.visited_on AS visitedOn, v.notes, v.owner
      FROM places p LEFT JOIN visits v ON v.place_id = p.id WHERE p.id = ?
    `).get(placeId);
    if (!place) throw httpError(404, "Place not found.");

    const payload = await readJson(request);
    const visit = validateVisit(payload);
    const before = place.owner ? place : null;
    const refusal = whyRefused(me, before, visit);
    if (refusal) refuse(identity, "visit.write", url.pathname, refusal);
    // Visits are added per region. Marks older versions made on a whole country can still be changed
    // or removed.
    if (place.kind === "country" && !before && (visit.user1 || visit.user2)) {
      throw httpError(400, "Add the regions you visited, not the whole country.");
    }
    if (!visit.user1 && !visit.user2) {
      database.prepare("DELETE FROM visits WHERE place_id = ?").run(placeId);
    } else {
      database
        .prepare(`
          INSERT INTO visits (place_id, user1, user2, visited_on, notes, owner, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(place_id) DO UPDATE SET
            user1 = excluded.user1,
            user2 = excluded.user2,
            visited_on = excluded.visited_on,
            notes = excluded.notes,
            owner = excluded.owner,
            updated_at = CURRENT_TIMESTAMP
        `)
        .run(placeId, Number(visit.user1), Number(visit.user2), visit.visitedOn, visit.notes, ownerAfter(me, before, visit));
    }
    sendJson(response, 200, { visits: getVisits(database) });
    return;
  }

  if (request.method === "GET" || request.method === "HEAD") {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      throw httpError(404, "Not found.");
    }
    serveStatic(request, response, url.pathname, staticDirectory);
    return;
  }

  throw httpError(404, "Not found.");
}

function validateName(value) {
  if (typeof value !== "string") throw httpError(400, "name must be a string.");
  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH) {
    throw httpError(400, `name must be between 1 and ${MAX_NAME_LENGTH} characters.`);
  }
  if (/[\p{Cc}\p{Cf}<>]/u.test(name)) throw httpError(400, "name contains characters that are not allowed.");
  return name;
}

function validateVisit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "A JSON object is required.");
  }
  if (typeof value.user1 !== "boolean" || typeof value.user2 !== "boolean") {
    throw httpError(400, "user1 and user2 must be boolean values.");
  }
  const visitedOn = value.visitedOn ?? null;
  if (
    visitedOn !== null &&
    (typeof visitedOn !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(visitedOn) ||
      new Date(`${visitedOn}T00:00:00.000Z`).toISOString().slice(0, 10) !== visitedOn)
  ) {
    throw httpError(400, "visitedOn must be a valid YYYY-MM-DD date or null.");
  }
  const notes = value.notes ?? "";
  if (typeof notes !== "string" || notes.length > 2000) {
    throw httpError(400, "notes must be a string of 2000 characters or fewer.");
  }
  if (!value.user1 && !value.user2 && (visitedOn || notes.trim())) {
    throw httpError(400, "A visit date or note requires at least one traveler to be selected.");
  }
  return { user1: value.user1, user2: value.user2, visitedOn, notes };
}

async function readJson(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw httpError(415, "Content-Type must be application/json.");
  }

  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw httpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw httpError(400, "Request body must be valid JSON.");
  }
}

function serveStatic(request, response, requestPath, staticDirectory) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(requestPath);
  } catch {
    throw httpError(400, "Invalid URL path.");
  }
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const resolvedPath = path.resolve(staticDirectory, relativePath);
  if (!resolvedPath.startsWith(`${path.resolve(staticDirectory)}${path.sep}`)) {
    throw httpError(404, "Not found.");
  }

  let filePath = resolvedPath;
  if (!existsSync(filePath) && path.extname(relativePath) === "") {
    filePath = path.join(staticDirectory, "index.html");
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw httpError(404, "Not found.");
  }

  // Precompressed copies: map data (scripts/build-map-data.js) and Vite assets
  // (scripts/compress-assets.js). Vite file names carry a content hash, so they never change.
  const compressedPath = `${filePath}.gz`;
  const originalType = contentType(filePath);
  const serveGzip = request.headers["accept-encoding"]?.includes("gzip") && existsSync(compressedPath);
  const hashedAsset =
    path.basename(path.dirname(filePath)) === "assets" && /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(path.basename(filePath));
  if (serveGzip) filePath = compressedPath;
  const headers = {
    "Content-Type": originalType,
    "Cache-Control": filePath.endsWith("index.html")
      ? "no-cache"
      : hashedAsset
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600",
  };
  if (existsSync(compressedPath)) headers.Vary = "Accept-Encoding";
  if (serveGzip) headers["Content-Encoding"] = "gzip";
  if (request.method === "HEAD") {
    response.writeHead(200, headers);
    response.end();
    return;
  }
  response.writeHead(200, headers);
  createReadStream(filePath).pipe(response);
}

export function getPrometheusMetrics(database, databasePath, metrics = { requests: new Map(), errors: new Map(), durations: new Map() }) {
  const lines = [
    "# HELP homelab_map_db_up Whether the SQLite database can be queried.",
    "# TYPE homelab_map_db_up gauge",
  ];
  let stats;
  let dbUp = 1;
  try {
    database.prepare("SELECT 1").get();
    stats = getStats(database);
  } catch (error) {
    dbUp = 0;
    log({ level: "error", event: "metrics_database_query_failed", message: error.message });
  }
  lines.push(`homelab_map_db_up ${dbUp}`);
  lines.push("# HELP homelab_map_db_size_bytes SQLite database file size in bytes.");
  lines.push("# TYPE homelab_map_db_size_bytes gauge");
  lines.push(`homelab_map_db_size_bytes ${fileSize(databasePath)}`);
  lines.push("# HELP homelab_map_db_wal_size_bytes SQLite write-ahead log size in bytes.");
  lines.push("# TYPE homelab_map_db_wal_size_bytes gauge");
  lines.push(`homelab_map_db_wal_size_bytes ${fileSize(`${databasePath}-wal`)}`);

  if (stats) {
    for (const [metric, kind] of [
      ["homelab_map_visited_countries_total", "countries"],
      ["homelab_map_visited_regions_total", "regions"],
    ]) {
      lines.push(`# HELP ${metric} Visited places grouped by traveler and continent.`);
      lines.push(`# TYPE ${metric} gauge`);
      for (const continent of stats.continents) {
        for (const user of ["user1", "user2", "both", "combined"]) {
          lines.push(
            `${metric}{user="${user}",continent="${escapeLabel(continent.name)}"} ${continent[user][kind]}`
          );
        }
      }
    }
  }

  lines.push("# HELP homelab_map_http_requests_total Total HTTP requests.");
  lines.push("# TYPE homelab_map_http_requests_total counter");
  for (const [key, count] of metrics.requests) {
    const [method, route, status] = key.split("|");
    lines.push(
      `homelab_map_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${status}"} ${count}`
    );
  }

  lines.push("# HELP homelab_map_http_errors_total HTTP requests returning an error status.");
  lines.push("# TYPE homelab_map_http_errors_total counter");
  for (const [key, count] of metrics.errors) {
    const [route, status] = key.split("|");
    lines.push(
      `homelab_map_http_errors_total{route="${escapeLabel(route)}",status="${status}"} ${count}`
    );
  }

  lines.push("# HELP homelab_map_http_request_duration_seconds HTTP request latency.");
  lines.push("# TYPE homelab_map_http_request_duration_seconds histogram");
  for (const [key, entry] of metrics.durations) {
    const [method, route] = key.split("|");
    for (let index = 0; index < durationBuckets.length; index += 1) {
      lines.push(
        `homelab_map_http_request_duration_seconds_bucket{method="${escapeLabel(method)}",route="${escapeLabel(route)}",le="${durationBuckets[index]}"} ${entry.buckets[index]}`
      );
    }
    lines.push(
      `homelab_map_http_request_duration_seconds_bucket{method="${escapeLabel(method)}",route="${escapeLabel(route)}",le="+Inf"} ${entry.count}`
    );
    lines.push(
      `homelab_map_http_request_duration_seconds_sum{method="${escapeLabel(method)}",route="${escapeLabel(route)}"} ${entry.sum}`
    );
    lines.push(
      `homelab_map_http_request_duration_seconds_count{method="${escapeLabel(method)}",route="${escapeLabel(route)}"} ${entry.count}`
    );
  }

  return `${lines.join("\n")}\n${authzMetrics()}`;
}

function metricRoute(method, pathname) {
  if (pathname === "/healthz" || pathname === "/metrics") return pathname;
  if (/^\/api\/visits\/[^/]+$/.test(pathname)) return "/api/visits/:id";
  if (pathname === "/api/visits") return "/api/visits";
  if (pathname === "/api/stats") return "/api/stats";
  if (pathname === "/api/travelers") return "/api/travelers";
  if (pathname === "/api/me") return "/api/me";
  if (/^\/api\/travelers\/[^/]+$/.test(pathname)) return "/api/travelers/:id";
  if (pathname.startsWith("/api/")) return "api_other";
  return method === "GET" || method === "HEAD" ? "static" : "other";
}

function contentType(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".json":
    case ".topojson":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".webmanifest":
      return "application/manifest+json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function fileSize(filePath) {
  try {
    return statSync(filePath).size;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

function escapeLabel(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function increment(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function log(fields) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...fields }));
}
