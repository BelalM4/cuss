// Finals season: a "Finals" section on the Today panel and a sheet to set each
// final's date, room, weight and target grade, with the score needed to get there.
// Professors see where their students stand going into the final.
import { useEffect, useState } from "react";
import { Icon, Loadable, Modal, useApp } from "./ui.jsx";
import { api, shortCourse } from "./lib/util.js";

// Same math as lib/finals.js, so the calculator updates while you type.
export function neededScore(current, weight, target) {
  if (current == null || target == null || target === "" || !(weight > 0) || weight > 100) return null;
  const w = weight / 100;
  return Math.round(((target - current * (1 - w)) / w) * 10) / 10;
}

const fmtWhen = (iso) =>
  new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function countdown(f) {
  if (!f.startsAt) return { text: "Add date", cls: "later" };
  const days = f.daysLeft;
  if (days < 0) return { text: "Done", cls: "done" };
  if (days === 0) return { text: "Today", cls: "urgent" };
  if (days === 1) return { text: "Tomorrow", cls: "urgent" };
  return { text: `${days} days`, cls: days <= 3 ? "soon" : "later" };
}

function neededLine(f) {
  if (f.needed == null) return f.weight ? "Set a target grade" : "Add how much it counts";
  if (f.needed <= 0) return `${f.target}% is locked in`;
  if (f.needed > 100) return `${f.target}% is out of reach · best possible ${f.range?.highest}%`;
  return `Need ${f.needed}% for ${f.target}%`;
}

// --- Today panel section -----------------------------------------------------

export function FinalsSection({ finals, retry, ask, openFinals }) {
  const { isTeacher } = useApp();
  const list = finals.data;
  const upcoming = (list || []).filter((f) => !f.startsAt || f.daysLeft >= 0);
  return (
    <>
      <div className="panel-label finals-label">
        <span>Finals</span>
        <button type="button" className="link-btn" onClick={() => openFinals(null)}>
          {isTeacher ? "Set up" : "Edit"}
        </button>
      </div>
      <Loadable className="deadlines" state={finals.state} error={finals.error} retry={retry} skeletons={2}>
        {list &&
          (upcoming.length ? (
            upcoming.map((f, i) => {
              const c = countdown(f);
              return (
                <li key={f.courseId}>
                  <button type="button" className={`deadline final-row ${c.cls}`} style={{ animationDelay: `${i * 40}ms` }} onClick={() => openFinals(f.courseId)}>
                    <span className="bar" />
                    <span className="info">
                      <span className="title">{shortCourse(f.courseName)} final</span>
                      <span className="meta">{f.startsAt ? `${fmtWhen(f.startsAt)}${f.room ? ` · ${f.room}` : ""}` : "No date yet"}</span>
                      {!isTeacher && <span className={`need need-${f.status || "none"}`}>{neededLine(f)}</span>}
                    </span>
                    <span className="when">{c.text}</span>
                  </button>
                </li>
              );
            })
          ) : (
            <li className="empty-note">No finals coming up.</li>
          ))}
      </Loadable>
      {list?.some((f) => f.startsAt) && (
        <div className="finals-actions">
          {isTeacher ? (
            <>
              <button type="button" className="btn ghost small" onClick={() => ask("Who in my class needs a strong final to get a C? Check finals readiness and tell me who to reach out to before the final.")}>
                <Icon name="chart" size={15} /> Who needs help
              </button>
              <button type="button" className="btn ghost small" onClick={() => ask("Draft an announcement for my class about the final: when and where it is, what it covers, and an optional review session. Leave [brackets] for anything I need to decide.")}>
                <Icon name="megaphone" size={15} /> Review session
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn small" onClick={() => ask("Make me a day-by-day study plan for my finals, starting today.")}>
                <Icon name="list" size={15} /> Study plan
              </button>
              <button type="button" className="btn ghost small" onClick={() => ask("What score do I need on each of my finals, and what's the best grade I can still get?")}>
                <Icon name="chart" size={15} /> What I need
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}

// --- Finals sheet -----------------------------------------------------------

// `target` is { courseId } (null courseId = all classes) while open, else null.
export function FinalsSheet({ target, onClose, finals, reload }) {
  const { isTeacher } = useApp();
  const list = finals.data || [];
  const shown = target?.courseId ? list.filter((f) => f.courseId === target.courseId) : list;
  return (
    <Modal open={!!target} onClose={onClose} closeOnBackdrop className="class-sheet" aria-labelledby="finalsTitle">
      {target && (
        <div className="sheet-inner">
          <div className="dialog-head">
            <div>
              <div className="sheet-kicker">Finals</div>
              <h2 id="finalsTitle">{target.courseId && shown[0] ? `${shortCourse(shown[0].courseName)} final` : isTeacher ? "Your finals" : "Your finals"}</h2>
            </div>
            <button type="button" className="icon-btn ghost" title="Close" aria-label="Close" onClick={onClose}>
              <Icon name="x" />
            </button>
          </div>
          {!shown.length && <p className="empty-note">No classes found.</p>}
          {shown.map((f) => (
            <FinalEditor key={f.courseId} final={f} reload={reload} onClose={onClose} />
          ))}
        </div>
      )}
    </Modal>
  );
}

const toLocalInput = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function FinalEditor({ final: f, reload, onClose }) {
  const { isTeacher, toast, send, closePanels } = useApp();
  const [when, setWhen] = useState(toLocalInput(f.startsAt));
  const [room, setRoom] = useState(f.room || "");
  const [weight, setWeight] = useState(f.weight ?? "");
  const [targetGrade, setTargetGrade] = useState(f.target ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setWhen(toLocalInput(f.startsAt));
    setRoom(f.room || "");
    setWeight(f.weight ?? "");
    setTargetGrade(f.target ?? "");
  }, [f.startsAt, f.room, f.weight, f.target]);

  const needed = neededScore(f.currentScore, Number(weight), targetGrade === "" ? null : Number(targetGrade));
  const best = f.currentScore != null && Number(weight) > 0 ? Math.round((f.currentScore * (1 - weight / 100) + Number(weight)) * 10) / 10 : null;

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api(`/api/finals/${f.courseId}`, {
        method: "PUT",
        body: { startsAt: when ? new Date(when).toISOString() : null, room, weight: weight === "" ? null : Number(weight), target: targetGrade === "" ? null : Number(targetGrade) },
      });
      toast("Final saved", when ? "Reminders are set for 3 days and 1 day before." : shortCourse(f.courseName), { iconName: "bell" });
      reload();
    } catch (err) {
      toast("Couldn't save that", err.message, { iconName: "alert" });
    } finally {
      setSaving(false);
    }
  };

  const ask = (text) => {
    onClose();
    closePanels();
    send(text);
  };

  return (
    <form className="final-card" onSubmit={save}>
      <div className="final-card-head">
        <b>{f.courseName}</b>
        {!isTeacher && f.currentScore != null && <span className="chip">Now {f.currentScore}%{f.currentGrade ? ` · ${f.currentGrade}` : ""}</span>}
      </div>
      <div className="final-fields">
        <label>
          Date &amp; time
          <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        </label>
        <label>
          Room
          <input value={room} onChange={(e) => setRoom(e.target.value)} placeholder="e.g. HH 135" maxLength={80} />
        </label>
        <label>
          Counts for (%)
          <input type="number" min="1" max="100" step="0.5" value={weight} onChange={(e) => setWeight(e.target.value)} placeholder="e.g. 25" />
        </label>
        {!isTeacher && (
          <label>
            Target grade (%)
            <input type="number" min="0" max="110" step="0.5" value={targetGrade} onChange={(e) => setTargetGrade(e.target.value)} placeholder="e.g. 90" />
          </label>
        )}
      </div>

      {!isTeacher && (
        <div className={`calc need-${needed == null ? "none" : needed <= 0 ? "locked" : needed > 100 ? "out_of_reach" : needed > 90 ? "stretch" : "on_track"}`} aria-live="polite">
          {f.currentScore == null
            ? "Canvas doesn't show a current grade for this class yet."
            : needed == null
              ? "Add how much the final counts and your target to see what you need."
              : needed <= 0
                ? `You keep ${targetGrade}% even with a 0 on the final.`
                : needed > 100
                  ? `${targetGrade}% isn't reachable anymore. A 100 on the final gets you ${best}%.`
                  : `You need ${needed}% on the final to finish with ${targetGrade}%.`}
        </div>
      )}

      {isTeacher && <Readiness courseId={f.courseId} weight={f.weight} />}

      <div className="lib-editor-row final-buttons">
        <button type="submit" className="btn small" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        {!isTeacher ? (
          <>
            <button type="button" className="btn ghost small" onClick={() => ask(`Make me a practice final for ${f.courseName} from the course materials.`)}>
              <Icon name="sparkles" size={15} /> Practice final
            </button>
            <button type="button" className="btn ghost small" onClick={() => ask(`Make me a review sheet for the ${f.courseName} final and save it to the class.`)}>
              <Icon name="note" size={15} /> Review sheet
            </button>
          </>
        ) : (
          <button type="button" className="btn ghost small" onClick={() => ask(`Build a review quiz for the ${f.courseName} final from the course materials that I can share with students.`)}>
            <Icon name="sparkles" size={15} /> Review quiz
          </button>
        )}
      </div>
    </form>
  );
}

const READY_LABELS = { out_of_reach: "Can't reach a C", stretch: "Needs 90+ for a C", on_track: "On track", locked: "C locked in" };

function Readiness({ courseId, weight }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    setData(null);
    api(`/api/teacher/finals/${courseId}`).then(setData, (err) => setError(err.message));
  }, [courseId, weight]);
  if (error) return <div className="empty-note">{error}</div>;
  if (!data) return <div className="empty-note">Checking your students…</div>;
  if (!data.summary) return <div className="calc need-none">Add how much the final counts to see which students need a strong final for a C.</div>;
  const s = data.summary;
  return (
    <div className="readiness">
      <div className="readiness-chips">
        <span className="need-chip need-out_of_reach">{s.outOfReach} can't reach a C</span>
        <span className="need-chip need-stretch">{s.stretch} need 90+</span>
        <span className="need-chip need-on_track">{s.onTrack} on track</span>
        <span className="need-chip need-locked">{s.locked} locked in</span>
      </div>
      <ul className="readiness-list">
        {data.students
          .filter((st) => st.status === "out_of_reach" || st.status === "stretch")
          .map((st) => (
            <li key={st.id}>
              <span>{st.name}</span>
              <span className="muted">
                {st.currentScore}% now · {READY_LABELS[st.status]}
                {st.status === "stretch" ? ` (needs ${st.neededForC}%)` : ""}
              </span>
            </li>
          ))}
      </ul>
    </div>
  );
}
