import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { neededScore, gradeRange } from "../lib/finals.js";
import { startFakeClaude, startCuss, client } from "./helpers.js";

test("needed score on the final", () => {
  // 88.4 now, final is 20%, aiming for 90 → needs 96.4
  assert.equal(neededScore(88.4, 20, 90), 96.4);
  assert.equal(neededScore(95, 20, 70), -30); // locked in
  assert.ok(neededScore(41, 30, 70) > 100); // out of reach
  assert.equal(neededScore(80, 0, 90), null);
  assert.equal(neededScore(null, 20, 90), null);
  assert.deepEqual(gradeRange(88.4, 20), { lowest: 70.7, highest: 90.7 });
});

let claude, cuss, student, prof;
before(async () => {
  claude = await startFakeClaude(() => [{ type: "text", text: "ok" }]);
  cuss = await startCuss({ ANTHROPIC_BASE_URL: claude.url });
  student = client(cuss.url);
  await student.loginDemo("Finals Student");
  prof = client(cuss.url);
  await prof.loginDemo("Dr. Maya Chen", { professor: true });
});
after(async () => {
  await cuss.stop();
  claude.close();
});

test("demo students start with a finals season", async () => {
  const finals = await student.json("/api/finals");
  assert.equal(finals.length, 3);
  assert.ok(finals.every((f) => f.startsAt && f.weight && f.target));
  const bio = finals.find((f) => f.courseId === 101);
  assert.equal(bio.needed, 96.4);
  assert.equal(bio.status, "stretch");
  // soonest first
  assert.deepEqual(finals.map((f) => f.courseId), [103, 101, 102]);
});

test("saving a final sets reminders and puts it on the calendar", async () => {
  const startsAt = new Date(Date.now() + 5 * 864e5).toISOString();
  const saved = await student.json("/api/finals/102", { method: "PUT", json: { startsAt, room: "HUM 300", weight: 30, target: 93 } });
  assert.equal(saved.room, "HUM 300");
  assert.equal(saved.needed, 97.7);
  const bad = await student.request("/api/finals/102", { method: "PUT", json: { weight: 150 } });
  assert.equal(bad.status, 400);
  const ics = await (await student.request("/calendar.ics")).text();
  assert.match(ics, /UID:final-102@cuss-canvas/);
  assert.match(ics, /LOCATION:HUM 300/);
});

test("only the professor sees finals readiness", async () => {
  const denied = await student.request("/api/teacher/finals/101");
  assert.equal(denied.status, 403);
  const finals = await prof.json("/api/finals");
  assert.deepEqual(finals.map((f) => f.courseId), [101]);
  const ready = await prof.json("/api/teacher/finals/101");
  assert.equal(ready.weight, 20);
  assert.equal(ready.summary.students, 8);
  // Kevin has a 41: no score on a 20% final gets him to a C.
  assert.equal(ready.students[0].name, "Kevin Nguyen");
  assert.equal(ready.students[0].status, "out_of_reach");
});

test("demo finals land at real local times, not the server's", async () => {
  const { zonedTime } = await import("../lib/finals.js");
  const iso = zonedTime(3, 8, 0, "America/Los_Angeles");
  const shown = new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" });
  assert.equal(shown, "8:00 AM");
  const ny = zonedTime(3, 13, 30, "America/New_York");
  assert.equal(new Date(ny).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }), "1:30 PM");
});
