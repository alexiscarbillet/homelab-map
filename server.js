import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, createMetrics, createMetricsHandler } from "./src/app.js";
import { createDatabase } from "./src/database.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const databasePath = process.env.DB_PATH || path.join(root, "data", "map.db");
const database = createDatabase(databasePath);
const metrics = createMetrics();
const application = createApp({ database, databasePath, metrics });
const port = Number(process.env.PORT || 8080);
const server = createServer(application);

// Prometheus metrics on their own port when METRICS_PORT is set (homelab-app chart, identity).
const metricsPort = Number.parseInt(process.env.METRICS_PORT ?? "", 10);
const metricsServer = Number.isInteger(metricsPort)
  ? createServer(createMetricsHandler({ database, databasePath, metrics }))
  : null;
metricsServer?.listen(metricsPort, "0.0.0.0", () => {
  console.log(
    JSON.stringify({ timestamp: new Date().toISOString(), level: "info", event: "metrics_listening", port: metricsPort })
  );
});

server.listen(port, "0.0.0.0", () => {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "server_started",
      port,
      database: databasePath,
    })
  );
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: "info", event: "shutdown_started", signal }));
  metricsServer?.close();
  server.close(() => {
    database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    database.close();
    process.exit(0);
  });
  setTimeout(() => {
    database.close();
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
