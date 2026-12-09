// "Connect with your calendar link": works with any school's Canvas, no
// school approval or access token needed. Every Canvas account has a private
// calendar feed (Calendar → Calendar Feed) built for subscribing from other
// apps. It lists assignments and events with due dates, course names and links,
// but no grades, files or messages, so Cuss runs in a deadlines-only mode.
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

const FEED_PATH = /^\/feeds\/calendars\/user_[A-Za-z0-9]{10,120}\.ics$/;
const MAX_BYTES = 5 * 1024 * 1024;
const TTL = 10 * 60e3; // read each feed at most every 10 minutes

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// Accepts what students paste (webcal://, extra spaces) and returns the https
// feed URL, or throws a friendly error.
export function normalizeFeedUrl(raw) {
  let text = String(raw || "").trim();
  if (!text) throw fail("Paste your Canvas calendar link.");
  text = text.replace(/^webcals?:\/\//i, "https://");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw fail("That isn't a link. In Canvas, open Calendar, click Calendar Feed, and copy the whole link.");
  }
  const testing = process.env.CALENDAR_ALLOW_PRIVATE === "true"; // local test servers only
  if (url.protocol === "http:" && !testing) url.protocol = "https:";
  if (!["https:", ...(testing ? ["http:"] : [])].includes(url.protocol) || url.username || url.password || (url.port && url.port !== "443" && !testing)) {
    throw fail("That isn't a Canvas calendar link.");
  }
  if (!FEED_PATH.test(url.pathname)) {
    throw fail("That isn't a Canvas calendar link. It should end like /feeds/calendars/user_…ics. In Canvas: Calendar → Calendar Feed.");
  }
  url.search = "";
  url.hash = "";
  return url.href;
}

// Don't let a pasted link make the server fetch something on a private network.
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return privateAddress(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

async function assertPublicHost(hostname) {
  if (process.env.CALENDAR_ALLOW_PRIVATE === "true") return; // tests only
  if (net.isIP(hostname) || /\.(local|internal|localhost)$/i.test(hostname) || hostname === "localhost") throw fail("That isn't a Canvas calendar link.");
  let addrs;
  try {
    addrs = await dns.lookup(hostname, { all: true });
  } catch {
    throw fail("Couldn't find that Canvas site. Check the link and try again.");
  }
  if (!addrs.length || addrs.some((a) => privateAddress(a.address))) throw fail("That isn't a Canvas calendar link.");
}

export async function downloadFeed(feedUrl) {
  let url = new URL(normalizeFeedUrl(feedUrl));
  // Follow at most 3 redirects, re-checking each hop.
  for (let hop = 0; hop < 4; hop++) {
    await assertPublicHost(url.hostname);
    let res;
    try {
      res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20000), headers: { Accept: "text/calendar" } });
    } catch {
      throw fail("Couldn't reach Canvas. Try again in a minute.", 502);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location"), url);
      if (url.protocol !== "https:" && process.env.CALENDAR_ALLOW_PRIVATE !== "true") throw fail("That isn't a Canvas calendar link.");
      continue;
    }
    if (res.status === 404 || res.status === 401) throw fail("Canvas didn't recognize that calendar link. Copy it again from Calendar → Calendar Feed.");
    if (!res.ok) throw fail(`Canvas returned an error (${res.status}). Try again in a minute.`, 502);
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        reader.cancel();
        throw fail("That calendar is too big to read.", 502);
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!/BEGIN:VCALENDAR/.test(text)) throw fail("That link didn't return a Canvas calendar.");
    return text;
  }
  throw fail("Too many redirects from that link.", 502);
}

// --- iCalendar parsing -------------------------------------------------------

const unescapeText = (s = "") => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

function parseDate(value, params) {
  if (!value) return null;
  const m = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  // All-day items: treat as due at 11:59 PM that day (UTC-agnostic noon would
  // shift dates; Canvas sends timed due dates in UTC anyway).
  if (!h) return new Date(Number(y), Number(mo) - 1, Number(d), 23, 59).toISOString();
  if (z) return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)).toISOString();
  // Floating/TZID times: best effort as UTC.
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)).toISOString();
}

export function parseFeed(ics) {
  const lines = ics.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const events = [];
  let ev = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") ev = {};
    else if (line === "END:VEVENT") {
      if (ev) events.push(ev);
      ev = null;
    } else if (ev) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const [name, ...params] = line.slice(0, i).split(";");
      ev[name.toUpperCase()] = { value: line.slice(i + 1), params };
    }
  }
  return events.map((e) => {
    const summary = unescapeText(e.SUMMARY?.value || "Untitled");
    const course = summary.match(/\s\[([^\]]+)\]\s*$/)?.[1] || null;
    const url = e.URL?.value || null;
    const uid = e.UID?.value || "";
    const courseId = Number((url || "").match(/course_(\d+)/)?.[1] || (url || "").match(/\/courses\/(\d+)/)?.[1]) || null;
    const assignment = uid.match(/assignment-(\d+)/)?.[1];
    return {
      key: uid || crypto.createHash("sha1").update(summary + (e.DTSTART?.value || "")).digest("hex"),
      type: assignment ? "assignment" : "calendar_event",
      id: Number(assignment || uid.match(/(\d+)$/)?.[1]) || null,
      title: course ? summary.replace(/\s\[[^\]]+\]\s*$/, "") : summary,
      course,
      courseId,
      dueAt: parseDate(e.DTSTART?.value, e.DTSTART?.params),
      url,
    };
  });
}

// --- The deadlines-only data layer --------------------------------------------

const cache = new Map(); // feed url -> { until, events }

export async function feedEvents(feedUrl) {
  const hit = cache.get(feedUrl);
  if (hit && hit.until > Date.now()) return hit.events;
  const events = downloadFeed(feedUrl).then(parseFeed);
  cache.set(feedUrl, { until: Date.now() + TTL, events });
  events.catch(() => cache.delete(feedUrl));
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
  return events;
}

export function courseIdFor(name) {
  // Events without a course link still need a stable numeric id for class notes.
  return 900000000 + (parseInt(crypto.createHash("sha1").update(name).digest("hex").slice(0, 7), 16) % 99999999);
}

export async function courses(feedUrl) {
  const byName = new Map();
  for (const e of await feedEvents(feedUrl)) {
    if (!e.course) continue;
    if (!byName.has(e.course)) byName.set(e.course, { id: e.courseId || courseIdFor(e.course), name: e.course });
  }
  return [...byName.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({ role: "student", totalStudents: null, id: c.id, name: c.name, code: c.name.split(/\s[-–]\s/)[0], term: null, currentGrade: null, currentScore: null, teachers: [] }));
}

export async function deadlines(feedUrl, { daysAhead = 14, daysBack = 0 } = {}) {
  const start = Date.now() - daysBack * 864e5;
  const end = Date.now() + daysAhead * 864e5;
  return (await feedEvents(feedUrl))
    .filter((e) => e.dueAt && new Date(e.dueAt) >= start && new Date(e.dueAt) <= end)
    .map((e) => ({ ...e, courseId: e.courseId || (e.course ? courseIdFor(e.course) : null), points: null, submitted: false, graded: false, missing: false, late: false, markedDone: false }))
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
}

// A stable account id per feed, so the same link always opens the same data.
// 19 digits starting with 7: far above real Canvas ids (any school) and the
// demo school's 9,000,000,000+ range.
export function feedUserId(feedUrl) {
  const n = BigInt("0x" + crypto.createHash("sha256").update(feedUrl).digest("hex").slice(0, 15)) % 10n ** 18n;
  return "7" + n.toString().padStart(18, "0");
}
