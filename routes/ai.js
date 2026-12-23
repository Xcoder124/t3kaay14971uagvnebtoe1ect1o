// Retired AI endpoints (COST-PAY-011 / RC4-003):
// All /ai/* routes return HTTP 410 AI_CHECKS_RETIRED with zero billing, capacity, or voter DB mutations.
// Preserves active /admin/forms/submissions read endpoint.
import { firestoreList } from "../lib/firebase.js";
import { toMillis } from "../lib/crypto.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const retired = (c) => c.json({ code: "AI_CHECKS_RETIRED", error: "AI Checks are no longer available." }, 410);

export function registerAiRoutes(app) {
  app.post("/ai/voters/add", retired);
  app.get("/ai/validation-status", retired);
  app.post("/ai/validate-name", retired);
  app.post("/ai/manual-verification", retired);
  app.get("/ai/manual-verification/:id/status", retired);

  app.get("/admin/forms/submissions", requireAuth, requireRole("admin"), async (c) => {
    const now = new Date();
    const currentYear = now.getFullYear();
    const startYear = now.getMonth() < 5 ? currentYear - 1 : currentYear;
    const sy = `${startYear}-${startYear + 1}`;
    const list = await firestoreList(c.env, `forms/${sy}/submissions`).catch(() => []);
    list.sort((a, b) => toMillis(b.submittedAt || b.submittedAtMs) - toMillis(a.submittedAt || a.submittedAtMs));
    const sliced = list.slice(0, 50);
    let lastUpdated = null;
    const submissions = sliced.map((data) => {
      const ms = toMillis(data.submittedAt || data.submittedAtMs);
      const submittedAt = ms > 0 ? new Date(ms).toISOString() : null;
      if (!lastUpdated && submittedAt) lastUpdated = submittedAt;
      return {
        id: data._docId,
        grade: data.grade,
        section: data.section,
        count: Array.isArray(data.names) ? data.names.length : 0,
        submittedAt,
        encoder: data.encoder,
      };
    });
    return c.json({ sy, lastUpdated, submissions });
  });
}
