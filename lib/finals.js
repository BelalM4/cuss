// Finals season: each class's final exam (when, where, how much it counts),
// what score the student needs to hit their target grade, and for professors,
// how the class is set up going into the final.
import crypto from "node:crypto";
import * as canvas from "./canvas.js";
import { getConfig, getState, readJson, saveState, writeJson } from "./store.js";

const FILE = "finals.json";
const DAY = 24 * 60 * 60e3;
// Reminders before each final: 3 days and 1 day ahead.
const REMIND_BEFORE = [3 * DAY, DAY];
// The grade a professor's readiness view measures against (a C).
export const PASSING = 70;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// Demo University's finals, from each syllabus's grading weights, set a week or
// two out so the demo always has a finals season.
// A wall-clock time (hour:minute in `timeZone`) `days` from today, as UTC.
export function zonedTime(days, hour, minute, timeZone) {
  const parts = (d) =>
    Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
        .formatToParts(d)
        .map((x) => [x.type, Number(x.value)]),
    );
  const day = parts(new Date(Date.now() + days * DAY));
  // Treat the wanted wall time as UTC, then shift by the zone's offset at that moment.
  const guess = Date.UTC(day.year, day.month - 1, day.day, hour, minute);
  const seen = parts(new Date(guess));
  const offset = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute) - guess;
  return new Date(guess - offset).toISOString();
}

function demoFinals() {
  // Demo University is in California unless the student's time zone is known.
  const tz = getConfig().timeZone || "America/Los_Angeles";
  const at = (days, hour, minute = 0) => zonedTime(days, hour, minute, tz);
  return {
    101: { startsAt: at(8, 10, 15), room: "HH 135", weight: 20, target: 90 },
    102: { startsAt: at(10, 13), room: "HUM 210", weight: 30, target: 90 },
    103: { startsAt: at(6, 8), room: "TH 331", weight: 30, target: 85 },
  };
}

function load() {
  const data = readJson(FILE, null);
  if (data) return data;
  const fresh = { courses: getConfig().demo ? demoFinals() : {} };
  writeJson(FILE, fresh);
  return fresh;
}
const save = (data) => writeJson(FILE, data);

// Score needed on the final (0-100) to finish with `target`, when the final is
// `weight` percent of the grade and `current` is the grade on everything else.
// Above 100 means the target is out of reach; at or below 0 means it's locked in.
export function neededScore(current, weight, target) {
  if (current == null || target == null || !(weight > 0) || weight > 100) return null;
  const w = weight / 100;
  return Math.round(((target - current * (1 - w)) / w) * 10) / 10;
}

// The best and worst grade still possible, from a 0 or a 100 on the final.
export function gradeRange(current, weight) {
  if (current == null || !(weight > 0)) return null;
  const w = weight / 100;
  const round = (x) => Math.round(x * 10) / 10;
  return { lowest: round(current * (1 - w)), highest: round(current * (1 - w) + 100 * w) };
}

function status(needed) {
  if (needed == null) return null;
  if (needed <= 0) return "locked"; // target reached whatever happens on the final
  if (needed > 100) return "out_of_reach";
  if (needed > 90) return "stretch";
  return "on_track";
}

function validate(input = {}) {
  const out = {};
  if (input.startsAt !== undefined) {
    if (input.startsAt === null || input.startsAt === "") out.startsAt = null;
    else {
      const d = new Date(input.startsAt);
      if (isNaN(d)) throw fail("Pick a valid date and time for the final.");
      out.startsAt = d.toISOString();
    }
  }
  if (input.room !== undefined) out.room = String(input.room || "").trim().slice(0, 80);
  for (const key of ["weight", "target"]) {
    if (input[key] === undefined) continue;
    if (input[key] === null || input[key] === "") {
      out[key] = null;
      continue;
    }
    const n = Number(input[key]);
    const max = key === "weight" ? 100 : 110;
    if (!Number.isFinite(n) || n < 0 || n > max || (key === "weight" && n === 0)) {
      throw fail(key === "weight" ? "The final's weight should be between 1 and 100 percent." : "Pick a target grade between 0 and 110 percent.");
    }
    out[key] = Math.round(n * 10) / 10;
  }
  return out;
}

// In-app reminders 3 days and 1 day before the final (only ones still ahead).
function setReminders(courseId, courseName, final) {
  const state = getState();
  state.customReminders = (state.customReminders || []).filter((r) => r.finalExam !== Number(courseId));
  if (final?.startsAt) {
    const start = new Date(final.startsAt).getTime();
    for (const before of REMIND_BEFORE) {
      const at = start - before;
      if (at <= Date.now()) continue;
      const when = before === DAY ? "tomorrow" : "in 3 days";
      state.customReminders.push({
        id: crypto.randomUUID(),
        finalExam: Number(courseId),
        text: `Final ${when}: ${courseName || "your class"}${final.room ? ` (${final.room})` : ""}`,
        remindAt: new Date(at).toISOString(),
        sent: false,
      });
    }
  }
  saveState(state);
}

function present(course, final) {
  const current = course.currentScore ?? null;
  const weight = final?.weight ?? null;
  const target = final?.target ?? null;
  const needed = neededScore(current, weight, target);
  return {
    courseId: course.id,
    courseName: course.name,
    code: course.code || null,
    currentScore: current,
    currentGrade: course.currentGrade ?? null,
    startsAt: final?.startsAt || null,
    room: final?.room || "",
    weight,
    target,
    needed,
    status: status(needed),
    range: gradeRange(current, weight),
    daysLeft: final?.startsAt ? Math.ceil((new Date(final.startsAt) - Date.now()) / DAY) : null,
  };
}

// Every class with its final (or a blank one to fill in), soonest first.
export async function listFinals({ role } = {}) {
  const data = load();
  const want = role || getConfig().role || "student";
  const courses = (await canvas.listCourses()).filter((c) => (want === "teacher" ? c.role === "teacher" : c.role !== "teacher"));
  return courses
    .map((c) => present(c, data.courses[String(c.id)]))
    .sort((a, b) => (a.startsAt || "9999").localeCompare(b.startsAt || "9999"));
}

export async function setFinal(courseId, input) {
  const id = Number(courseId);
  if (!Number.isInteger(id) || id <= 0) throw fail("Unknown class.");
  const course = (await canvas.listCourses()).find((c) => c.id === id);
  if (!course) throw fail("That class isn't in your Canvas.", 404);
  const patch = validate(input);
  const data = load();
  const final = { ...(data.courses[String(id)] || {}), ...patch };
  data.courses[String(id)] = final;
  save(data);
  setReminders(id, course.name, final);
  return present(course, final);
}

export function removeFinal(courseId) {
  const data = load();
  const existed = Boolean(data.courses[String(Number(courseId))]);
  delete data.courses[String(Number(courseId))];
  save(data);
  setReminders(courseId, "", null);
  return existed;
}

// For a professor: where each student stands going into the final, measured
// against a C. Only the professor ever sees this.
export async function finalsReadiness(courseId) {
  const id = Number(courseId);
  const final = load().courses[String(id)] || {};
  const roster = await canvas.getRosterStatus(id);
  const weight = final.weight ?? null;
  const students = roster.students.map((s) => {
    const needed = neededScore(s.currentScore, weight, PASSING);
    return { id: s.id, name: s.name, currentScore: s.currentScore, missing: s.missing, neededForC: needed, status: status(needed) };
  });
  const count = (st) => students.filter((s) => s.status === st).length;
  return {
    courseId: id,
    startsAt: final.startsAt || null,
    room: final.room || "",
    weight,
    summary: weight
      ? { students: students.length, locked: count("locked"), onTrack: count("on_track"), stretch: count("stretch"), outOfReach: count("out_of_reach") }
      : null,
    // Students who need a strong final (or can't reach a C) come first.
    students: students.sort((a, b) => (b.neededForC ?? -999) - (a.neededForC ?? -999)),
  };
}

// Finals for the calendar feed, with alerts a day and an hour ahead.
export function finalsEvents(finals) {
  const stamp = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s = "") => String(s).replace(/[\\;,]/g, (m) => "\\" + m).replace(/\n/g, "\\n");
  const lines = [];
  for (const f of finals) {
    if (!f.startsAt) continue;
    const title = `Final: ${f.code || f.courseName}`;
    lines.push(
      "BEGIN:VEVENT",
      `UID:final-${f.courseId}@cuss-canvas`,
      `DTSTAMP:${stamp(Date.now())}`,
      `DTSTART:${stamp(f.startsAt)}`,
      `DTEND:${stamp(new Date(f.startsAt).getTime() + 2 * 60 * 60e3)}`,
      `SUMMARY:${esc(title)}`,
      ...(f.room ? [`LOCATION:${esc(f.room)}`] : []),
      `DESCRIPTION:${esc(`${f.courseName}${f.needed != null && f.needed > 0 && f.needed <= 100 ? `\nYou need ${f.needed}% on this final for a ${f.target}%.` : ""}`)}`,
      "BEGIN:VALARM",
      "TRIGGER:-P1D",
      "ACTION:DISPLAY",
      `DESCRIPTION:${esc(title)} tomorrow`,
      "END:VALARM",
      "BEGIN:VALARM",
      "TRIGGER:-PT1H",
      "ACTION:DISPLAY",
      `DESCRIPTION:${esc(title)} in 1 hour`,
      "END:VALARM",
      "END:VEVENT",
    );
  }
  return lines;
}
