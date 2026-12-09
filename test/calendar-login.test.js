import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { normalizeFeedUrl, parseFeed, downloadFeed, feedUserId } from "../lib/calendar-feed.js";
import { startFakeClaude, startCuss, client } from "./helpers.js";

const at = (days, h = 23, m = 59) => {
  const d = new Date(Date.now() + days * 864e5);
  d.setUTCHours(h, m, 0, 0);
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
};
// Shaped like a real Canvas calendar feed, with a folded line and escapes.
const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Instructure//Canvas//EN",
  "BEGIN:VEVENT", `DTSTART:${at(2)}`, "SUMMARY:Problem Set 6\\, part 2 [ECON 301-01 Fall 2026]",
  "URL;VALUE=URI:https://canvas.example.edu/calendar?include_contexts=course_5501&month=12#assignment_88001",
  "UID:event-assignment-88001", "END:VEVENT",
  "BEGIN:VEVENT", `DTSTART:${at(5, 17, 0)}`, "SUMMARY:Final paper draft [AAS 591-02 Fall 20",
  " 26]", "URL;VALUE=URI:https://canvas.example.edu/calendar?include_contexts=course_5502#assignment_88002",
  "UID:event-assignment-88002", "END:VEVENT",
  "BEGIN:VEVENT", `DTSTART:${at(40)}`, "SUMMARY:Too far away [ECON 301-01 Fall 2026]",
  "URL;VALUE=URI:https://canvas.example.edu/calendar?include_contexts=course_5501#assignment_88003",
  "UID:event-assignment-88003", "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("reads a Canvas calendar feed", () => {
  const events = parseFeed(ICS);
  assert.equal(events.length, 3);
  assert.equal(events[0].title, "Problem Set 6, part 2");
  assert.equal(events[0].course, "ECON 301-01 Fall 2026");
  assert.equal(events[0].courseId, 5501);
  assert.equal(events[1].course, "AAS 591-02 Fall 2026");
  assert.equal(events[1].type, "assignment");
});

test("only accepts Canvas calendar links, from any school", async () => {
  const good = "https://canvas.ucsd.edu/feeds/calendars/user_AbCdEfGhIjKlMnOp123.ics";
  assert.equal(normalizeFeedUrl(good), good);
  assert.equal(normalizeFeedUrl("webcal://sfsu.instructure.com/feeds/calendars/user_AbCdEfGhIjKlMnOp123.ics "), "https://sfsu.instructure.com/feeds/calendars/user_AbCdEfGhIjKlMnOp123.ics");
  assert.throws(() => normalizeFeedUrl("https://evil.example.com/anything"), /calendar link/);
  assert.throws(() => normalizeFeedUrl("not a link"), /isn't a link/);
  // No fetching private or internal addresses.
  await assert.rejects(downloadFeed("https://127.0.0.1/feeds/calendars/user_AbCdEfGhIjKlMnOp123.ics"), /isn't a Canvas calendar link/);
  await assert.rejects(downloadFeed("https://localhost/feeds/calendars/user_AbCdEfGhIjKlMnOp123.ics"), /isn't a Canvas calendar link/);
  assert.match(feedUserId(good), /^7\d{18}$/);
});

let feedServer, feedUrl, claude, cuss;
before(async () => {
  feedServer = http.createServer((req, res) => {
    if (req.url === "/feeds/calendars/user_TestFeedToken1234.ics") return res.writeHead(200, { "content-type": "text/calendar" }).end(ICS);
    res.writeHead(404).end();
  });
  await new Promise((r) => feedServer.listen(0, "127.0.0.1", r));
  feedUrl = `http://127.0.0.1:${feedServer.address().port}/feeds/calendars/user_TestFeedToken1234.ics`;
  claude = await startFakeClaude(() => [{ type: "text", text: "ok" }]);
  cuss = await startCuss({ CALENDAR_ALLOW_PRIVATE: "true", ANTHROPIC_BASE_URL: claude.url });
});
after(async () => {
  await cuss.stop();
  claude.close();
  feedServer.close();
});

test("a student connects with their calendar link and gets deadlines", async () => {
  const info = await (await fetch(`${cuss.url}/auth/info`)).json();
  assert.equal(info.calendarLogin, true);
  const c = client(cuss.url);
  const bad = await c.request("/auth/calendar", { method: "POST", json: { url: feedUrl.replace("Token1234", "Wrong12345") } });
  assert.equal(bad.status, 400);
  const ok = await c.request("/auth/calendar", { method: "POST", json: { url: feedUrl, name: "Belal" } });
  assert.equal(ok.status, 200);
  const status = await c.json("/api/status");
  assert.equal(status.connection, "calendar");
  assert.equal(status.studentName, "Belal");
  const courses = await c.json("/api/courses");
  assert.deepEqual(courses.map((x) => x.id).sort(), [5501, 5502]);
  const { upcoming, missing } = await c.json("/api/deadlines?days=14");
  assert.deepEqual(upcoming.map((d) => d.title), ["Problem Set 6, part 2", "Final paper draft"]);
  assert.deepEqual(missing, []);
  assert.deepEqual(await c.json("/api/inbox"), []);
  // Finals and class notes work on calendar courses too.
  const finals = await c.json("/api/finals");
  assert.equal(finals.length, 2);
  const note = await c.request("/api/library/5501/notes", { method: "POST", json: { title: "Ch 9 notes", text: "Elasticity" } });
  assert.equal(note.status, 200);
  // Things the feed can't do say so plainly.
  const overview = await c.request("/api/library/5501/import", { method: "POST" });
  if (overview.status !== 404) assert.match((await overview.json()).error || "", /calendar link/);
  // Same link later opens the same account.
  const again = client(cuss.url);
  await again.request("/auth/calendar", { method: "POST", json: { url: feedUrl } });
  assert.equal((await again.json("/api/status")).studentName, "Belal");
});
