import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startFakeClaude, startCuss, client } from "./helpers.js";

// A tiny stand-in for a school's Canvas that accepts one token.
const GOOD = "1234~goodtoken";
let canvas, canvasUrl, claude, cuss;
before(async () => {
  canvas = http.createServer((req, res) => {
    const ok = req.headers.authorization === `Bearer ${GOOD}`;
    res.setHeader("content-type", "application/json");
    if (!ok) return res.writeHead(401).end(JSON.stringify({ errors: [{ message: "Invalid access token." }] }));
    if (req.url.startsWith("/api/v1/users/self/profile")) return res.end(JSON.stringify({ id: 4242, name: "Sam Real", short_name: "Sam" }));
    if (req.url.startsWith("/api/v1/courses")) return res.end(JSON.stringify([{ id: 9, name: "ECON 301 – Intermediate Micro", course_code: "ECON 301", enrollments: [{ type: "student", computed_current_score: 88 }] }]));
    res.end("[]");
  });
  await new Promise((r) => canvas.listen(0, "127.0.0.1", r));
  canvasUrl = `http://127.0.0.1:${canvas.address().port}`;
  claude = await startFakeClaude(() => [{ type: "text", text: "ok" }]);
  cuss = await startCuss({ CANVAS_URL: canvasUrl, SCHOOL_NAME: "SFSU", ALLOW_TOKEN_LOGIN: "true", ANTHROPIC_BASE_URL: claude.url });
});
after(async () => {
  await cuss.stop();
  claude.close();
  canvas.close();
});

test("login page learns token login is on for the school", async () => {
  const info = await (await fetch(`${cuss.url}/auth/info`)).json();
  assert.equal(info.tokenLogin, true);
  assert.equal(info.schoolName, "SFSU");
  assert.equal(info.canvasUrl, canvasUrl);
});

test("a real Canvas token signs in, a bad one doesn't", async () => {
  const c = client(cuss.url);
  const bad = await c.request("/auth/token", { method: "POST", json: { token: "nope" } });
  assert.equal(bad.status, 400);
  const good = await c.request("/auth/token", { method: "POST", json: { token: `Bearer ${GOOD}` } });
  assert.equal(good.status, 200);
  const status = await c.json("/api/status");
  assert.equal(status.demo, false);
  assert.equal(status.studentName, "Sam");
  const courses = await c.json("/api/courses");
  assert.equal(courses[0].code, "ECON 301");
});

test("token guessing is rate limited", async () => {
  const c = client(cuss.url);
  let last;
  for (let i = 0; i < 42; i++) last = await c.request("/auth/token", { method: "POST", json: { token: "guess" + i } });
  assert.equal(last.status, 429);
});
