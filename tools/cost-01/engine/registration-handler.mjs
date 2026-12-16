// Snapshot 0b4eac0, extracted from routes/voters.js and lib helpers.
// Only the route body runs here. Middleware and infrastructure are external.
function sanitizeInput(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/[<>]/g, "")
    .replace(/javascript:/gi, "")
    .replace(/data:/gi, "")
    .replace(/vbscript:/gi, "")
    .replace(/on\w+\s*=/gi, "")
    .replace(/&#x0*[0-9a-f]+;/gi, "")
    .replace(/&#0*[0-9]+;/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}
function authorizeRegistrationAction({ config, adminOverride = false, overrideReason = "", nowMs = Date.now() }) {
    const reg = config?.schedule?.registration || {};
    if (!Number.isFinite(reg.deadlineMs)) {
        return { allowed: true, code: "NO_DEADLINE_SET", status: 200 };
    }
    if (nowMs < reg.deadlineMs) {
        return { allowed: true, code: "BEFORE_DEADLINE", status: 200 };
    }
    // Check active temporary override
    if (reg.overrideActive === true && (!Number.isFinite(reg.overrideExpiresAtMs) || nowMs < reg.overrideExpiresAtMs)) {
        return { allowed: true, code: "OVERRIDE_WINDOW_ACTIVE", status: 200, overridden: true };
    }
    // Explicit per-request admin override
    if (adminOverride === true) {
        if (!overrideReason || String(overrideReason).trim().length < 5) {
            return { allowed: false, code: "OVERRIDE_REASON_REQUIRED", status: 400, error: "An override justification (at least 5 characters) is required." };
        }
        return { allowed: true, code: "ADMIN_OVERRIDE", status: 200, overridden: true };
    }
    return {
        allowed: false,
        code: "REGISTRATION_CLOSED",
        status: 403,
        error: "Registration and corrections are locked because the registration deadline has passed."
    };
}

const ElectionMgmt={authorizeRegistrationAction}
export async function add(c,{requireElectionScope,readElectionControl,getUnifiedConfig,
 logAdminAction,getOrGenerateCode,firestoreList,hashPasswordPBKDF2,encryptAccessCode,
 buildSetWrite,crypto,hashLVN,encryptLVN,commitAdministrativeMutation,invalidate}) {

    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({error: "Administrative roster changes require a non-open election."}, 409);
    const body = await c.req.json().catch(() => ({}));
    const electionConfig = await getUnifiedConfig(c.env);
    const regAuth = ElectionMgmt.authorizeRegistrationAction({
      config: electionConfig,
      adminOverride: body.adminOverride === true,
      overrideReason: body.overrideReason || "",
      nowMs: Date.now()
    });
    if (!regAuth.allowed) return c.json({ error: regAuth.error, code: regAuth.code }, regAuth.status);
    if (regAuth.overridden) {
      await logAdminAction(c, "REGISTRATION_OVERRIDE_BULK_ADD", {
        reason: sanitizeInput(body.overrideReason || "Admin override"),
        electionId: electionConfig.electionId
      });
    }

    const grade = sanitizeInput(body.grade || "");
    const section = sanitizeInput(body.section || "").toUpperCase();
    const names = Array.isArray(body.names) ? body.names.map((n) => sanitizeInput(n)).filter(Boolean) : [];
    if (!grade || Number.isNaN(parseInt(grade))) return c.json({ error: "Invalid grade value." }, 400);
    if (!section) return c.json({ error: "Section is required." }, 400);
    if (names.length === 0) return c.json({ error: "At least one student name is required." }, 400);

    const targetGrade = String(parseInt(grade));
    const sectionKey = `${targetGrade}_${section}`;
    const [sectionData, gradePrefix, existingVoters] = await Promise.all([
      getOrGenerateCode(c.env, "section_data", sectionKey),
      getOrGenerateCode(c.env, "grade_prefix", targetGrade),
      firestoreList(c.env, "voters")
    ]);

    const accessCode = sectionData.access_code;
    const sectionPrefix = sectionData.prefix;
    const hashedCode = await hashPasswordPBKDF2(accessCode.toUpperCase());
    const encCode = encryptAccessCode(c.env, accessCode);

    const existingByName = new Map();
    for (const v of existingVoters) {
      if (v.name) existingByName.set(String(v.name).toUpperCase().trim(), v);
    }

    const writes = [];
    let added = 0;
    let updated = 0;

    for (const rawName of names) {
      const cleanName = rawName.toUpperCase().trim();
      const existing = existingByName.get(cleanName);
      if (existing) {
        if (!existing._updateTime || existing.hasVoted === true) return c.json({error:"Protected voter record requires reconciliation."},409);
        writes.push(
          buildSetWrite(c.env, `voters/${existing._docId}`, {
            grade: targetGrade,
            section,
            code: hashedCode,
            codeHash: encCode,
            updatedAtMs: Date.now()
          }, {currentDocument:{updateTime:existing._updateTime}})
        );
        updated++;
      } else {
        const lvn = `${gradePrefix}${sectionPrefix}${crypto.randomInt(1000000, 9999999)}`;
        const hashedLVN = hashLVN(c.env, lvn);
        writes.push(
          buildSetWrite(c.env, `voters/${hashedLVN}`, {
            lvnEncrypted: encryptLVN(c.env, lvn),
            lvnLast4: lvn.slice(-4),
            name: cleanName,
            nameKey: cleanName,
            grade: targetGrade,
            section,
            code: hashedCode,
            codeHash: encCode,
            hasVoted: false,
            addedAt: new Date().toISOString()
          }, { merge: false, currentDocument:{exists:false} })
        );
        added++;
      }
    }

    await commitAdministrativeMutation(c.env, scope, control, writes);
    invalidate("voters:roster");
    await logAdminAction(c, "VOTERS_UPSERT", { grade: targetGrade, section, added, updated });
    return c.json({ success: true, message: `Processed ${names.length}. Promoted/Updated: ${updated}, New: ${added}`, accessCode });
}
