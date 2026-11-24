import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { defaultRateLimit, isValidEmail, normalizeEmail, normalizeTitle, renderPetition } from "../src/index.js";

test("email normalization and basic format validation", () => {
  assert.equal(normalizeEmail("  Student@Example.EDU  "), "student@example.edu");
  assert.equal(isValidEmail("student@example.edu"), true);
  assert.equal(isValidEmail("student@invalid"), false);
  assert.equal(isValidEmail("not an email"), false);
  assert.equal(isValidEmail("x".repeat(250) + "@example.edu"), false);
});
test("petition titles are trimmed and bounded", () => {
  assert.equal(normalizeTitle("  Tuition petition  "), "Tuition petition");
  assert.equal(normalizeTitle(" "), null);
  assert.equal(normalizeTitle("x".repeat(129)), null);
});
test("message shows the count and at most five addresses", () => {
  const emails = Array.from({ length: 7 }, (_, i) => "student" + i + "@example.edu");
  const message = renderPetition("Tuition petition", emails, 7);
  assert.match(message, /Enlisted: 7/);
  assert.match(message, /student4@example.edu/);
  assert.doesNotMatch(message, /student5@example.edu/);
});
test("rate defaults are configurable starting values", () => {
  assert.deepEqual(defaultRateLimit("inline"), { max: 30, seconds: 60 });
  assert.deepEqual(defaultRateLimit("toggle"), { max: 10, seconds: 60 });
  assert.deepEqual(defaultRateLimit("list"), { max: 5, seconds: 60 });
  assert.deepEqual(defaultRateLimit("export"), { max: 3, seconds: 3600 });
  assert.equal(defaultRateLimit("unknown"), null);
});
test("D1 schema enforces unique emails and one enlistment per account", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const addUser = db.prepare("INSERT INTO users (telegram_id, email, created_at, updated_at) VALUES (?, ?, 'now', 'now')");
  addUser.run(10, "student@example.edu");
  assert.throws(() => addUser.run(11, "student@example.edu"), /UNIQUE constraint failed/);
  db.prepare("INSERT INTO users (telegram_id, email, created_at, updated_at) VALUES (12, 'other@example.edu', 'now', 'now')").run();
  db.prepare("INSERT INTO petitions (id, owner_id, title, created_at) VALUES ('p1', 10, 'Test', 'now')").run();
  const enlist = db.prepare("INSERT INTO enlistments (petition_id, user_id, email_snapshot, active, updated_at) VALUES ('p1', 12, 'other@example.edu', 1, 'now')");
  enlist.run();
  assert.throws(() => enlist.run(), /UNIQUE constraint failed/);
  db.close();
});
