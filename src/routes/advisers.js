import { getVoterRoster } from "./voters.js";
import { readElectionControl } from "../lib/election-control.js";
import { memo } from "../lib/cache.js";
import { firestoreAdd, firestoreDelete, firestoreList, firestoreRunQuery } from "../lib/firebase.js";
import { requireElectionScope } from "../lib/election-scope.js";
import { participationView } from "../lib/participation-view.js";
import { sanitizeInput } from "../lib/crypto.js";
import { logAdminAction, requireAuth, requireRole, verifyCSRF } from "../middleware/auth.js";

function normalizeClassroomKey(grade, section) {
  const g = String(grade || "").replace(/^grade\s*/i, "").trim().toLowerCase();
  const s = String(section || "").trim().toLowerCase();
  return `${g}|${s}`;
}

export function registerAdviserRoutes(app) {
  app.get("/admin/advisers", requireAuth, requireRole("admin"), async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    const key = `classroom-stats:${JSON.stringify([c.env.FIREBASE_PROJECT_ID, scope.electionId, scope._updateTime, control._updateTime])}`;
    const [advisersRaw, summary] = await Promise.all([
      firestoreList(c.env, "room_advisers"),
      memo(key, 20_000, async () => {
        const [roster, voted] = await Promise.all([
          getVoterRoster(c.env, { scope, control }),
          firestoreRunQuery(c.env, "voters", { where: [["hasVoted", "==", true]] })
        ]);
        const knownVoters = new Map(voted.map(voter => [voter._docId, voter]));
        const stats = Object.create(null);
        for (const voter of roster.voters) {
          const key = normalizeClassroomKey(voter.grade, voter.section);
          const classroom = stats[key] ??= { students: 0, voted: 0, unclassified: 0, historical: 0 };
          classroom.students++;
          const recorded = knownVoters.get(voter._docId);
          if (!recorded) continue;
          const view = participationView(recorded, scope.electionId);
          if (view.hasVoted === true) classroom.voted++;
          if (view.hasVoted === null) classroom.unclassified++;
          if (view.participation === "HISTORICAL") classroom.historical++;
        }
        return { stats, checkedAt: new Date().toISOString() };
      }, { allowStaleOnEmergency: false, scaleWithBudget: false })
    ]);
    const checkedScope = await requireElectionScope(c.env);
    const checkedControl = await readElectionControl(c.env, checkedScope);
    if (checkedScope._updateTime !== scope._updateTime || checkedControl._updateTime !== control._updateTime) {
      return c.json({ error: "Election or roster changed. Refresh classrooms." }, 409);
    }
    const advisers = advisersRaw
      .map((d) => {
        const st = summary.stats[normalizeClassroomKey(d.grade, d.section)] || { students: 0, voted: 0, unclassified: 0, historical: 0 };
        return { id: d._docId, name: d.name || "", grade: d.grade || "", section: d.section || "", ...st, status: st.unclassified > 0 ? "REVIEW REQUIRED" : st.voted > 0 ? "ACTIVE" : "INACTIVE" };
      })
      .sort((a, b) => a.grade.localeCompare(b.grade) || a.section.localeCompare(b.section) || a.name.localeCompare(b.name));
    c.header("Cache-Control", "no-store");
    return c.json({ advisers, electionId: scope.electionId, statusCheckedAt: summary.checkedAt });
  });

  app.post("/admin/advisers", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = sanitizeInput(body.name || "");
    const grade = sanitizeInput(body.grade || "");
    const section = sanitizeInput(body.section || "");
    if (!name || !grade || !section) return c.json({ error: "Room adviser name, grade level, and section handled are required." }, 400);
    const u = c.get("user");
    const created = await firestoreAdd(c.env, "room_advisers", { name, grade, section, createdBy: u?.email || u?.uid || "admin", createdAtMs: Date.now() });
    await logAdminAction(c, "REGISTER_CLASSROOM_ADVISER", { id: created._docId, name, grade, section });
    return c.json({ success: true, adviser: { id: created._docId, name, grade, section, students: 0, status: "INACTIVE" } }, 201);
  });

  app.delete("/admin/advisers/:id", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const id = sanitizeInput(c.req.param("id") || "");
    if (!id) return c.json({ error: "Adviser ID is required." }, 400);
    await firestoreDelete(c.env, `room_advisers/${encodeURIComponent(id)}`);
    await logAdminAction(c, "DELETE_CLASSROOM_ADVISER", { id });
    return c.json({ success: true });
  });
}
