// Canvas LMS REST API client, acting as the logged-in student (OAuth token
// from SSO login, refreshed automatically, or a personal access token).
import { currentUserId, getConfig } from "./store.js";
import { accessToken } from "./auth.js";
import { readFileForClaude } from "./files.js";
import * as feed from "./calendar-feed.js";

export class CanvasError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function baseUrl() {
  let url = getConfig().canvasUrl.trim();
  if (!url) throw new CanvasError("The app's Canvas address isn't set up (CANVAS_URL).", 500);
  if (!/^https?:\/\//.test(url)) url = "https://" + url;
  return url.replace(/\/+$/, "");
}

async function headers(extra = {}, opts) {
  const token = await accessToken(opts);
  if (!token) throw new CanvasError("You're not connected to Canvas. Please log in again.", 403);
  return { Authorization: `Bearer ${token}`, Accept: "application/json", ...extra };
}

function buildUrl(pathOrUrl, params) {
  const url = new URL(pathOrUrl.startsWith("http") ? pathOrUrl : baseUrl() + "/api/v1" + pathOrUrl);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(key, v));
    else url.searchParams.set(key, value);
  }
  return url;
}

// Calendar-link accounts have no Canvas API access: only what the feed lists.
export const CALENDAR_ONLY =
  "You connected Cuss with your Canvas calendar link, so it can see your deadlines but not grades, course files, messages or sending. Your school can turn on full Canvas sign-in for Cuss.";
const calendarFeed = () => (getConfig().connection === "calendar" ? getConfig().calendarFeed : null);

async function request(method, pathOrUrl, { params, body } = {}) {
  if (calendarFeed()) throw new CanvasError(CALENDAR_ONLY, 400);
  const send = async (opts) =>
    fetch(buildUrl(pathOrUrl, params), {
      method,
      headers: await headers(body ? { "Content-Type": "application/json" } : {}, opts),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  let res = await send();
  // An expired login gets one automatic refresh-and-retry.
  if (res.status === 401 && getConfig().refreshToken) res = await send({ forceRefresh: true });
  if (!res.ok) {
    let detail = "";
    try {
      const j = await res.json();
      detail = j.errors ? JSON.stringify(j.errors) : j.message || "";
    } catch {}
    const hint =
      res.status === 401
        ? "Canvas didn't allow that. If this keeps happening, log out and log back in."
        : res.status === 403
          ? "Canvas says you don't have permission for that."
          : res.status === 404
            ? "Canvas couldn't find that item."
            : `Canvas returned an error (${res.status}).`;
    // 401 from Canvas often just means "no permission for this item", so it is
    // reported as 403 to keep the browser from treating it as a logout.
    throw new CanvasError(`${hint} ${detail}`.trim(), res.status === 401 ? 403 : res.status);
  }
  return res;
}

// GET with automatic pagination via the Link header.
export async function get(path, params = {}, { maxPages = 10 } = {}) {
  let res = await request("GET", path, { params: { per_page: 100, ...params } });
  let data = await res.json();
  if (!Array.isArray(data)) return data;
  let pages = 1;
  let next = nextLink(res.headers.get("link"));
  while (next && pages < maxPages) {
    res = await request("GET", next);
    data = data.concat(await res.json());
    next = nextLink(res.headers.get("link"));
    pages++;
  }
  return data;
}

function nextLink(link) {
  if (!link) return null;
  const m = link.split(",").find((p) => p.includes('rel="next"'));
  return m ? m.match(/<([^>]+)>/)?.[1] : null;
}

export async function post(path, body) {
  const res = await request("POST", path, { body });
  return res.json();
}

// --- Helpers used by the agent and UI --------------------------------------

export function htmlToText(html = "") {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table|ul|ol)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function getProfile() {
  return get("/users/self/profile");
}

// The course list is read by almost every screen and tool; Canvas only needs
// to be asked once a minute per student.
const courseCache = new Map();
const COURSE_TTL = 60e3;
export async function listCourses() {
  const key = `${currentUserId() || "local"}|${getConfig().canvasUrl}`;
  const hit = courseCache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = fetchCourses();
  courseCache.set(key, { until: Date.now() + COURSE_TTL, value });
  value.catch(() => courseCache.delete(key));
  if (courseCache.size > 500) courseCache.delete(courseCache.keys().next().value);
  return value;
}

async function fetchCourses() {
  if (calendarFeed()) return feed.courses(calendarFeed());
  const courses = await get("/courses", {
    enrollment_state: "active",
    "include[]": ["total_scores", "term", "teachers"],
  });
  return courses
    .filter((c) => c.name && !c.access_restricted_by_date)
    .map((c) => {
      const enr = (c.enrollments || []).find((e) => e.type === "student") || c.enrollments?.[0] || {};
      const teaches = (c.enrollments || []).some((e) => /^(teacher|ta)$/.test(e.type));
      return {
        role: teaches ? "teacher" : "student",
        totalStudents: c.total_students ?? null,
        id: c.id,
        name: c.name,
        code: c.course_code,
        term: c.term?.name,
        currentGrade: enr.computed_current_grade ?? null,
        currentScore: enr.computed_current_score ?? null,
        teachers: (c.teachers || []).map((t) => ({ id: t.id, name: t.display_name })),
      };
    });
}

// Everything due in a window (assignments, quizzes, discussions, events...)
// from the Canvas planner, which already knows what's been submitted.
export async function getDeadlines({ daysAhead = 14, daysBack = 0 } = {}) {
  if (calendarFeed()) return feed.deadlines(calendarFeed(), { daysAhead, daysBack });
  const start = new Date(Date.now() - daysBack * 864e5);
  const end = new Date(Date.now() + daysAhead * 864e5);
  const items = await get("/planner/items", {
    start_date: start.toISOString(),
    end_date: end.toISOString(),
  });
  return items
    .map((it) => {
      const p = it.plannable || {};
      const sub = it.submissions || {};
      return {
        key: `${it.plannable_type}-${it.plannable_id}`,
        type: it.plannable_type,
        id: it.plannable_id,
        courseId: it.course_id,
        course: it.context_name,
        title: p.title || p.name || "Untitled",
        dueAt: p.due_at || it.plannable_date,
        points: p.points_possible ?? null,
        url: it.html_url ? new URL(it.html_url, baseUrl()).href : null,
        submitted: Boolean(sub.submitted),
        graded: Boolean(sub.graded),
        missing: Boolean(sub.missing),
        late: Boolean(sub.late),
        markedDone: Boolean(it.planner_override?.marked_complete),
      };
    })
    .filter((d) => d.dueAt)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
}

export async function getMissing() {
  if (calendarFeed()) return [];
  const items = await get("/users/self/missing_submissions", { "include[]": ["course"], filter: ["submittable"] });
  return items.map((a) => ({
    id: a.id,
    courseId: a.course_id,
    course: a.course?.name,
    title: a.name,
    dueAt: a.due_at,
    url: a.html_url,
  }));
}

export async function getCourseOverview(courseId) {
  const [course, modules] = await Promise.all([
    get(`/courses/${courseId}`, { "include[]": ["syllabus_body"] }),
    get(`/courses/${courseId}/modules`, { "include[]": ["items"] }).catch(() => []),
  ]);
  return {
    id: course.id,
    name: course.name,
    syllabus: htmlToText(course.syllabus_body || "").slice(0, 15000),
    modules: modules.map((m) => ({
      id: m.id,
      name: m.name,
      items: (m.items || []).map((i) => ({
        type: i.type,
        title: i.title,
        // What to pass to read_course_item:
        itemId: i.type === "Page" ? i.page_url : i.content_id,
      })),
    })),
  };
}

export async function getInstructors(courseId) {
  const users = await get(`/courses/${courseId}/users`, {
    "enrollment_type[]": ["teacher", "ta"],
    "include[]": ["email", "enrollments"],
  });
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email || null,
    role: (u.enrollments || []).some((e) => e.type === "TeacherEnrollment") ? "Instructor" : "TA",
  }));
}

export async function getAnnouncements(courseIds, days = 14) {
  if (calendarFeed()) return [];
  if (!courseIds.length) return [];
  const items = await get("/announcements", {
    "context_codes[]": courseIds.map((id) => `course_${id}`),
    start_date: new Date(Date.now() - days * 864e5).toISOString(),
    end_date: new Date().toISOString(),
  });
  return items.map((a) => ({
    id: a.id,
    courseId: Number(String(a.context_code).replace("course_", "")),
    title: a.title,
    postedAt: a.posted_at,
    author: a.author?.display_name,
    message: htmlToText(a.message).slice(0, 3000),
  }));
}

const MAX_TEXT = 60000;

// Returns { text } or { pdf: base64, name } for the agent to read.
export async function readCourseItem(courseId, type, itemId) {
  const t = String(type).toLowerCase();
  const clip = (s) =>
    s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + `\n\n[Content cut at ${MAX_TEXT} characters - it continues in Canvas.]` : s;

  if (t === "page") {
    const p = await get(`/courses/${courseId}/pages/${encodeURIComponent(itemId)}`);
    return { text: clip(`# ${p.title}\n\n${htmlToText(p.body)}`) };
  }
  if (t === "assignment") {
    const a = await get(`/courses/${courseId}/assignments/${itemId}`, { "include[]": ["submission"] });
    return {
      text: clip(
        `# ${a.name}\nDue: ${a.due_at || "no due date"} | Points: ${a.points_possible ?? "?"} | ` +
          `Submitted: ${a.submission?.workflow_state === "submitted" || a.submission?.submitted_at ? "yes" : "no"}\n` +
          `Submission types: ${(a.submission_types || []).join(", ")}\n\n${htmlToText(a.description)}`,
      ),
    };
  }
  if (t === "discussion") {
    const d = await get(`/courses/${courseId}/discussion_topics/${itemId}`);
    return { text: clip(`# ${d.title}\n\n${htmlToText(d.message)}`) };
  }
  if (t === "quiz") {
    const q = await get(`/courses/${courseId}/quizzes/${itemId}`);
    return {
      text: `# ${q.title}\nDue: ${q.due_at || "none"} | Questions: ${q.question_count} | Time limit: ${
        q.time_limit ?? "none"
      } min\n\n${htmlToText(q.description)}`,
    };
  }
  if (t === "file") {
    const f = await get(`/courses/${courseId}/files/${itemId}`);
    const name = f.display_name || f.filename;
    const type = f["content-type"] || "";
    if (f.size > 20 * 1024 * 1024) return { text: `"${name}" is too large to read here (${Math.round(f.size / 1e6)} MB).` };
    // f.url carries its own verifier; only add the token if Canvas insists.
    let res = await fetch(f.url);
    if (res.status === 401 || res.status === 403) res = await fetch(f.url, { headers: await headers() });
    if (!res.ok) throw new CanvasError(`Couldn't download "${name}" (${res.status}).`, res.status);
    const item = await readFileForClaude(Buffer.from(await res.arrayBuffer()), name, type);
    if (item.text) item.text = clip(item.html ? htmlToText(item.text) : item.text);
    return item;
  }
  throw new CanvasError(`Unknown item type "${type}". Use page, assignment, discussion, quiz or file.`, 400);
}

export async function listFiles(courseId) {
  const files = await get(`/courses/${courseId}/files`, { sort: "updated_at", order: "desc" }, { maxPages: 3 });
  return files.map((f) => ({ id: f.id, name: f.display_name, type: f["content-type"], updatedAt: f.updated_at }));
}

// Sends a Canvas Inbox message (Canvas also emails it to the recipient).
export async function sendMessage({ courseId, recipientIds, subject, body }) {
  const result = await post("/conversations", {
    recipients: recipientIds.map(String),
    subject,
    body,
    context_code: courseId ? `course_${courseId}` : undefined,
    force_new: true,
    group_conversation: false,
  });
  return Array.isArray(result) ? result[0] : result;
}

// --- Canvas Inbox (reading and replying) -------------------------------------

function summarizeConversation(c) {
  return {
    id: c.id,
    subject: c.subject || "(no subject)",
    course: c.context_name || null,
    unread: c.workflow_state === "unread",
    lastMessage: htmlToText(c.last_message || "").slice(0, 300),
    lastMessageAt: c.last_message_at,
    messageCount: c.message_count,
    participants: (c.participants || []).map((p) => p.name),
  };
}

// scope: "inbox" (default), "unread" or "sent".
export async function listConversations({ scope = "inbox", limit = 20 } = {}) {
  if (calendarFeed()) return [];
  const items = await get("/conversations", { scope, per_page: limit }, { maxPages: 1 });
  return items.slice(0, limit).map(summarizeConversation);
}

// Reading a conversation marks it as read in Canvas, just like opening it there.
export async function getConversation(id) {
  const c = await get(`/conversations/${encodeURIComponent(id)}`);
  const names = Object.fromEntries((c.participants || []).map((p) => [p.id, p.name]));
  return {
    ...summarizeConversation(c),
    participantIds: (c.participants || []).map((p) => p.id),
    messages: (c.messages || [])
      .map((m) => ({ from: names[m.author_id] || "Unknown", fromId: m.author_id, at: m.created_at, body: htmlToText(m.body).slice(0, 6000) }))
      .sort((a, b) => new Date(a.at) - new Date(b.at)),
  };
}

export async function replyToConversation(id, body) {
  return post(`/conversations/${encodeURIComponent(id)}/add_message`, { body });
}

// --- Professor tools (need a teacher or TA enrollment in the course) ----------

// Every student's current score plus missing and late work, worst first.
export async function getRosterStatus(courseId) {
  const [enrollments, submissions] = await Promise.all([
    get(`/courses/${courseId}/enrollments`, { "type[]": ["StudentEnrollment"], "state[]": ["active"] }),
    get(`/courses/${courseId}/students/submissions`, { "student_ids[]": ["all"] }, { maxPages: 20 }),
  ]);
  const byStudent = new Map();
  for (const e of enrollments) {
    byStudent.set(e.user_id, { id: e.user_id, name: e.user?.name || "Student", currentScore: e.grades?.current_score ?? null, missing: 0, late: 0, needsGrading: 0 });
  }
  for (const s of submissions) {
    const st = byStudent.get(s.user_id);
    if (!st) continue;
    if (s.missing) st.missing++;
    if (s.late) st.late++;
    if (s.workflow_state === "submitted" || s.workflow_state === "pending_review") st.needsGrading++;
  }
  const students = [...byStudent.values()].sort((a, b) => b.missing - a.missing || (a.currentScore ?? 101) - (b.currentScore ?? 101));
  const scores = students.map((s) => s.currentScore).filter((x) => x != null);
  return {
    students,
    summary: {
      students: students.length,
      withMissingWork: students.filter((s) => s.missing > 0).length,
      below70: students.filter((s) => s.currentScore != null && s.currentScore < 70).length,
      classAverage: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
    },
  };
}

// Assignments with submissions waiting to be graded.
export async function getGradingQueue(courseId) {
  const items = await get(`/courses/${courseId}/assignments`, { order_by: "due_at" });
  return items
    .filter((a) => a.needs_grading_count > 0)
    .map((a) => ({ id: a.id, name: a.name, dueAt: a.due_at, needsGrading: a.needs_grading_count, url: a.html_url }));
}

export async function postAnnouncement(courseId, title, message) {
  return post(`/courses/${courseId}/discussion_topics`, { title, message, is_announcement: true });
}
