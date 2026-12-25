import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTINENTS = [
  "Africa",
  "Antarctica",
  "Asia",
  "Europe",
  "North America",
  "Oceania",
  "South America",
];

export const TRAVELERS = ["user1", "user2"];
export const DEFAULT_NAMES = { user1: "User 1", user2: "User 2" };
export const MAX_NAME_LENGTH = 40;

const dataDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data");
const defaultCatalogPath = path.join(dataDirectory, "catalog.json");

export function createDatabase(databasePath = process.env.DB_PATH || "./data/map.db", catalogPath = defaultCatalogPath) {
  if (databasePath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
  `);
  migrateTravelerColumns(database);
  database.exec(`

    CREATE TABLE IF NOT EXISTS places (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('country', 'region')),
      name TEXT NOT NULL,
      continent TEXT NOT NULL,
      country_id TEXT NOT NULL,
      country_name TEXT NOT NULL,
      code TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS visits (
      place_id TEXT PRIMARY KEY REFERENCES places(id),
      user1 INTEGER NOT NULL DEFAULT 0 CHECK (user1 IN (0, 1)),
      user2 INTEGER NOT NULL DEFAULT 0 CHECK (user2 IN (0, 1)),
      visited_on TEXT,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      owner TEXT NOT NULL DEFAULT 'both' CHECK (owner IN ('user1', 'user2', 'both')), -- permissions.js
      CHECK (user1 = 1 OR user2 = 1)
    );

    CREATE INDEX IF NOT EXISTS places_continent_kind_idx ON places(continent, kind);

    -- The two travelers' display names. Rows are created with the database; names change in the UI.
    CREATE TABLE IF NOT EXISTS travelers (
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND ${MAX_NAME_LENGTH}),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  migrateVisitOwner(database);
  const createTraveler = database.prepare("INSERT OR IGNORE INTO travelers (id, name) VALUES (?, ?)");
  for (const id of TRAVELERS) createTraveler.run(id, DEFAULT_NAMES[id]);

  seedPlaces(database, JSON.parse(readFileSync(catalogPath, "utf8")));
  return database;
}

// Databases created before the travelers were generic name their two visit columns after people.
// They are the 2nd and 3rd columns of visits (after place_id): rename them by position.
function migrateTravelerColumns(database) {
  const columns = database.prepare("PRAGMA table_info(visits)").all().map((column) => column.name);
  if (columns.length === 0 || columns.includes("user1")) return;
  const [, first, second] = columns;
  if (!first || !second || first === "visited_on" || second === "visited_on") {
    throw new Error("The visits table has an unexpected layout; refusing to migrate it.");
  }
  const quote = (name) => `"${name.replaceAll('"', '""')}"`;
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`ALTER TABLE visits RENAME COLUMN ${quote(first)} TO user1`);
    database.exec(`ALTER TABLE visits RENAME COLUMN ${quote(second)} TO user2`);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// Databases from before visits had an owner: a visit of one traveler is theirs, a shared one is both's.
function migrateVisitOwner(database) {
  const columns = database.prepare("PRAGMA table_info(visits)").all().map((column) => column.name);
  if (columns.includes("owner")) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      ALTER TABLE visits ADD COLUMN owner TEXT NOT NULL DEFAULT 'both' CHECK (owner IN ('user1', 'user2', 'both'));
      UPDATE visits SET owner = 'user1' WHERE user2 = 0;
      UPDATE visits SET owner = 'user2' WHERE user1 = 0;
    `);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getTravelers(database) {
  const rows = database.prepare("SELECT id, name FROM travelers").all();
  return Object.fromEntries(TRAVELERS.map((id) => [id, rows.find((row) => row.id === id)?.name ?? DEFAULT_NAMES[id]]));
}

export function renameTraveler(database, id, name) {
  database
    .prepare("UPDATE travelers SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(name, id);
  return getTravelers(database);
}

function seedPlaces(database, catalog) {
  const insert = database.prepare(`
    INSERT INTO places (id, kind, name, continent, country_id, country_name, code, type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      name = excluded.name,
      continent = excluded.continent,
      country_id = excluded.country_id,
      country_name = excluded.country_name,
      code = excluded.code,
      type = excluded.type
  `);

  database.exec("BEGIN IMMEDIATE");
  try {
    for (const place of catalog) {
      insert.run(
        place.id,
        place.kind,
        place.name,
        place.continent,
        place.countryId || place.id,
        place.countryName || place.name,
        place.code || "",
        place.type || ""
      );
      if (place.replaces) replacePlaces(database, place);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// Places merged into another one (the London boroughs): move their visits to it, then drop them.
// The merged visit has everyone who was in any part and the earliest date. Its notes list each part
// with its own date and notes, so nothing is lost.
function replacePlaces(database, { id, replaces }) {
  const marks = replaces.map(() => "?").join(", ");
  const old = database
    .prepare(`
      SELECT p.name, v.user1, v.user2, v.visited_on AS visitedOn, v.notes, v.owner
      FROM visits v JOIN places p ON p.id = v.place_id
      WHERE v.place_id IN (${marks})
      ORDER BY v.visited_on IS NULL, v.visited_on, p.name
    `)
    .all(...replaces);
  if (old.length > 0) {
    const saved = database
      .prepare("SELECT user1, user2, visited_on AS visitedOn, notes, owner FROM visits WHERE place_id = ?")
      .get(id);
    const all = saved ? [saved, ...old] : old;
    const owners = new Set(all.map((visit) => visit.owner));
    const lines = old.map(({ name, visitedOn, notes }) =>
      `${name}${visitedOn ? ` (${visitedOn})` : ""}${notes.trim() ? `: ${notes.trim()}` : ""}`);
    if (saved?.notes.trim()) lines.unshift(saved.notes.trim());
    database
      .prepare(`
        INSERT OR REPLACE INTO visits (place_id, user1, user2, visited_on, notes, owner)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        Math.max(...all.map((visit) => visit.user1)),
        Math.max(...all.map((visit) => visit.user2)),
        all.map((visit) => visit.visitedOn).filter(Boolean).sort()[0] ?? null,
        lines.join("\n"),
        owners.size === 1 ? all[0].owner : "both"
      );
    database.prepare(`DELETE FROM visits WHERE place_id IN (${marks})`).run(...replaces);
  }
  database.prepare(`DELETE FROM places WHERE id IN (${marks})`).run(...replaces);
}

export function getVisits(database) {
  return database
    .prepare(`
      SELECT place_id AS id, user1, user2, visited_on AS visitedOn, notes, owner
      FROM visits
      ORDER BY place_id
    `)
    .all();
}

export function getStats(database, selectedUser = "combined") {
  const totals = new Map();
  for (const continent of CONTINENTS) {
    totals.set(continent, emptyContinent(continent));
  }

  // Visits are recorded per region. A country counts as visited by a traveler as soon as one of its
  // regions is (or when the country itself was marked, which older versions allowed).
  const rows = database
    .prepare(`
      WITH marks AS (
        SELECT v.place_id, v.user1, v.user2
        FROM visits v JOIN places p ON p.id = v.place_id
        WHERE p.kind = 'region'
        UNION ALL
        SELECT p.country_id, MAX(v.user1), MAX(v.user2)
        FROM visits v JOIN places p ON p.id = v.place_id
        GROUP BY p.country_id
      )
      SELECT
        p.kind,
        p.continent,
        COUNT(*) AS total,
        SUM(CASE WHEN v.user1 = 1 THEN 1 ELSE 0 END) AS user1,
        SUM(CASE WHEN v.user2 = 1 THEN 1 ELSE 0 END) AS user2,
        SUM(CASE WHEN v.user1 = 1 AND v.user2 = 0 THEN 1 ELSE 0 END) AS user1Solo,
        SUM(CASE WHEN v.user2 = 1 AND v.user1 = 0 THEN 1 ELSE 0 END) AS user2Solo,
        SUM(CASE WHEN v.user1 = 1 AND v.user2 = 1 THEN 1 ELSE 0 END) AS both,
        SUM(CASE WHEN v.user1 = 1 OR v.user2 = 1 THEN 1 ELSE 0 END) AS combined
      FROM places p
      LEFT JOIN marks v ON v.place_id = p.id
      GROUP BY p.kind, p.continent
    `)
    .all();

  const travelers = {
    user1: emptyTraveler(),
    user2: emptyTraveler(),
    both: { countries: 0, regions: 0 },
    combined: { countries: 0, regions: 0 },
  };

  for (const row of rows) {
    const bucket = totals.get(row.continent);
    if (!bucket) continue;

    const kind = row.kind === "country" ? "countries" : "regions";
    bucket.total[kind] += row.total;
    for (const user of ["user1", "user2", "both", "combined"]) {
      bucket[user][kind] += row[user];
      travelers[user][kind] += row[user];
    }
    bucket.user1.solo[kind] += row.user1Solo;
    bucket.user2.solo[kind] += row.user2Solo;
    bucket.user1.shared[kind] += row.both;
    bucket.user2.shared[kind] += row.both;
    travelers.user1.solo[kind] += row.user1Solo;
    travelers.user2.solo[kind] += row.user2Solo;
    travelers.user1.shared[kind] += row.both;
    travelers.user2.shared[kind] += row.both;
  }

  for (const traveler of Object.values(travelers)) {
    traveler.countriesPercent = percentage(traveler.countries, totalsFor(totals, "countries"));
    traveler.regionsPercent = percentage(traveler.regions, totalsFor(totals, "regions"));
  }

  for (const bucket of totals.values()) {
    bucket.total = { ...bucket.total };
    for (const user of ["user1", "user2", "both", "combined"]) {
      bucket[user] = { ...bucket[user] };
    }
    bucket.user1.solo = { ...bucket.user1.solo };
    bucket.user1.shared = { ...bucket.user1.shared };
    bucket.user2.solo = { ...bucket.user2.solo };
    bucket.user2.shared = { ...bucket.user2.shared };
  }

  return {
    selectedUser,
    totals: {
      countries: totalsFor(totals, "countries"),
      regions: totalsFor(totals, "regions"),
    },
    travelers,
    continents: [...totals.values()],
  };
}

function emptyContinent(name) {
  return {
    name,
    total: { countries: 0, regions: 0 },
    user1: { countries: 0, regions: 0, solo: { countries: 0, regions: 0 }, shared: { countries: 0, regions: 0 } },
    user2: { countries: 0, regions: 0, solo: { countries: 0, regions: 0 }, shared: { countries: 0, regions: 0 } },
    both: { countries: 0, regions: 0 },
    combined: { countries: 0, regions: 0 },
  };
}

function emptyTraveler() {
  return {
    countries: 0,
    regions: 0,
    solo: { countries: 0, regions: 0 },
    shared: { countries: 0, regions: 0 },
  };
}

function totalsFor(totals, kind) {
  return [...totals.values()].reduce((total, bucket) => total + bucket.total[kind], 0);
}

function percentage(visited, total) {
  return total === 0 ? 0 : Math.round((visited / total) * 1000) / 10;
}
