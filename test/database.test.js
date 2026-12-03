import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDatabase, getStats, getVisits } from "../src/database.js";

test("seeds all Natural Earth places and calculates user and continent totals", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "homelab-map-db-"));
  const databasePath = path.join(directory, "map.db");
  const database = createDatabase(databasePath);

  try {
    assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    const emptyStats = getStats(database);
    assert.equal(emptyStats.totals.countries, 258);
    assert.equal(emptyStats.totals.regions, 4596);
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
    assert.equal(stats.travelers.user1.countries, 1);
    assert.equal(stats.travelers.user1.regions, 1);
    assert.equal(stats.travelers.user1.solo.countries, 1);
    assert.equal(stats.travelers.user1.shared.regions, 1);
    assert.equal(stats.travelers.user2.regions, 1);
    assert.equal(stats.travelers.both.regions, 1);
    assert.equal(stats.travelers.combined.countries, 1);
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
