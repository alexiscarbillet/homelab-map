import { DatabaseSync } from "node:sqlite";

const databasePath = process.env.DB_PATH || "/data/map.db";
const database = new DatabaseSync(databasePath);
try {
  database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
} finally {
  database.close();
}
