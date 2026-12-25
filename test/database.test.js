import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDatabase, getStats, getTravelers, getVisits, renameTraveler } from "../src/database.js";

test("seeds all Natural Earth places and calculates user and continent totals", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "homelab-map-db-"));
  const databasePath = path.join(directory, "map.db");
  const database = createDatabase(databasePath);

  try {
    assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    const emptyStats = getStats(database);
    assert.equal(emptyStats.totals.countries, 258);
    assert.equal(emptyStats.totals.regions, 4564);
    assert.equal(emptyStats.continents.length, 7);
    assert.equal(emptyStats.travelers.combined.countries, 0);

    database
      .prepare(`
        INSERT INTO visits (place_id, user1, user2, visited_on, notes)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run("country:BRA", 1, 0, "2024-06-11", "First trip");
    database
      .prepare(`
        INSERT INTO visits (place_id, user1, user2)
        VALUES (?, ?, ?)
      `)
      .run("region:ARG-1309", 1, 1);

    const stats = getStats(database);
    // Brazil was marked itself, Argentina counts through its region.
    assert.equal(stats.travelers.user1.countries, 2);
    assert.equal(stats.travelers.user2.countries, 1);
    assert.equal(stats.travelers.both.countries, 1);
    assert.equal(stats.travelers.user1.regions, 1);
    assert.equal(stats.travelers.user1.solo.countries, 1);
    assert.equal(stats.travelers.user1.shared.regions, 1);
    assert.equal(stats.travelers.user2.regions, 1);
    assert.equal(stats.travelers.both.regions, 1);
    assert.equal(stats.travelers.combined.countries, 2);
    assert.equal(stats.travelers.combined.regions, 1);
    assert.equal(
      stats.continents.find((continent) => continent.name === "South America").combined.regions,
      1
    );
    assert.equal(getVisits(database).length, 2);

    database.close();
    const reopened = createDatabase(databasePath);
    try {
      assert.equal(getVisits(reopened).length, 2);
      assert.equal(getStats(reopened).travelers.both.regions, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("counts a country once however many of its regions are visited", () => {
  const database = createDatabase(":memory:");
  try {
    const regions = database.prepare("SELECT id FROM places WHERE country_id = 'country:CAN' AND kind = 'region' ORDER BY id LIMIT 3").all();
    const insert = database.prepare("INSERT INTO visits (place_id, user1, user2) VALUES (?, ?, ?)");
    insert.run(regions[0].id, 1, 0);
    insert.run(regions[1].id, 1, 0);
    let { travelers } = getStats(database);
    assert.deepEqual([travelers.user1.countries, travelers.user1.regions], [1, 2]);
    assert.deepEqual([travelers.user2.countries, travelers.both.countries], [0, 0]);

    insert.run(regions[2].id, 0, 1);
    ({ travelers } = getStats(database));
    assert.equal(travelers.combined.countries, 1);
    assert.equal(travelers.both.countries, 1, "both have been to the country, in different regions");
    assert.equal(travelers.both.regions, 0);
  } finally {
    database.close();
  }
});

test("migrates a database whose visit columns were named after people, keeping visits and names", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const directory = mkdtempSync(path.join(tmpdir(), "homelab-map-migrate-"));
  const databasePath = path.join(directory, "map.db");
  try {
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      CREATE TABLE places (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('country', 'region')),
        name TEXT NOT NULL, continent TEXT NOT NULL, country_id TEXT NOT NULL, country_name TEXT NOT NULL,
        code TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '');
      CREATE TABLE visits (place_id TEXT PRIMARY KEY REFERENCES places(id),
        first_person INTEGER NOT NULL DEFAULT 0 CHECK (first_person IN (0, 1)),
        second_person INTEGER NOT NULL DEFAULT 0 CHECK (second_person IN (0, 1)),
        visited_on TEXT, notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (first_person = 1 OR second_person = 1));
      INSERT INTO places VALUES ('country:BRA', 'country', 'Brazil', 'South America', 'country:BRA', 'Brazil', 'BRA', '');
      INSERT INTO visits (place_id, first_person, second_person, visited_on) VALUES ('country:BRA', 1, 0, '2024-06-11');
    `);
    legacy.close();

    const database = createDatabase(databasePath);
    try {
      assert.deepEqual(getVisits(database).map(({ id, user1, user2, visitedOn }) => ({ id, user1, user2, visitedOn })),
        [{ id: "country:BRA", user1: 1, user2: 0, visitedOn: "2024-06-11" }]);
      assert.equal(getVisits(database)[0].owner, "user1", "a visit of one traveler is theirs");
      const schema = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'visits'").get().sql;
      assert.match(schema, /CHECK \(user1 = 1 OR user2 = 1\)/);
      assert.doesNotMatch(schema, /person/);
      assert.deepEqual(getTravelers(database), { user1: "User 1", user2: "User 2" });
      assert.throws(() => database.prepare("INSERT INTO visits (place_id, user1, user2) VALUES ('country:BRA', 0, 0)").run());
    } finally {
      database.close();
    }
    const reopened = createDatabase(databasePath);
    try {
      renameTraveler(reopened, "user1", "Robin");
      assert.equal(getTravelers(reopened).user1, "Robin");
    } finally {
      reopened.close();
    }
    const again = createDatabase(databasePath);
    try {
      assert.equal(getTravelers(again).user1, "Robin", "a restart must not reset renamed travelers");
    } finally {
      again.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("moves visits saved on London boroughs to the merged London region", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "homelab-map-london-"));
  const databasePath = path.join(directory, "map.db");
  try {
    const old = createDatabase(databasePath);
    const addPlace = old.prepare(`
      INSERT INTO places (id, kind, name, continent, country_id, country_name)
      VALUES (?, 'region', ?, 'Europe', 'country:GBR', 'United Kingdom')
    `);
    const catalog = JSON.parse(readFileSync(new URL("../data/catalog.json", import.meta.url), "utf8"));
    const [first, second, third] = catalog.find((place) => place.id === "region:GBR-London").replaces;
    addPlace.run(first, "Camden");
    addPlace.run(second, "Westminster");
    addPlace.run(third, "Hackney");
    const addVisit = old.prepare("INSERT INTO visits (place_id, user1, user2, visited_on, notes, owner) VALUES (?, ?, ?, ?, ?, ?)");
    addVisit.run(first, 1, 0, "2024-05-02", "Market", "user1");
    addVisit.run(second, 0, 1, "2023-01-09", "", "user2");
    old.close();

    // The second opening must change nothing more.
    for (let opening = 0; opening < 2; opening += 1) {
      const database = createDatabase(databasePath);
      try {
        assert.deepEqual(getVisits(database).map((visit) => ({ ...visit })), [{
          id: "region:GBR-London",
          user1: 1,
          user2: 1,
          visitedOn: "2023-01-09",
          notes: "Westminster (2023-01-09)\nCamden (2024-05-02): Market",
          owner: "both",
        }]);
        assert.equal(getStats(database).totals.regions, 4564);
      } finally {
        database.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
