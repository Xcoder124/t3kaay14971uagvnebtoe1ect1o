import { measureBackground } from "../lib/read-telemetry.js";
import { ballotAggregateWrite, projectAggregate } from "../lib/aggregate-sync.js";
import { publishVoterProjection } from "../lib/versioned-projection.js";
import {mutateQueue,readQueueStatus} from "../lib/election-queue.js";
import { sessionMatchesElection } from "../lib/election-baseline.js";
import { readElectionControl, ballotControlGuards } from "../lib/election-control.js";
import { chainHeadPrecondition } from "../lib/chain-guards.js";
import { assessResultOperation, selectInternalDashboard } from "../lib/result-safety.js";
import { executeResultOperation, validateResultRequest, ResultOperationError, loadPublicResults, isResultClosed } from "../lib/result-operations.js";
import { verifyChainCompleteness } from "../lib/chain-completeness.js";
import { isBoundCandidateSnapshot, candidatePointerGuard } from "../lib/candidate-snapshot.js";
import { loadChainSnapshot, loadReconciliationSnapshot, reconcileSnapshot } from "../lib/reconciliation.js";
import { participation } from "../lib/participation.js";
import { requireElectionScope, electionScopeGuard, classifyBallots, validElectionId } from "../lib/election-scope.js";
import crypto from "node:crypto";
import {
  buildDeleteWrite,
  buildSetWrite,
  firestoreCommit,
  firestoreCount,
  firestoreDeleteCollection,
  firestoreGet,
  firestoreList,
  firestoreRunQuery,
  firestoreSet,
  rtdbGet,
  rtdbRemove,
  rtdbTransaction
} from "../lib/firebase.js";
import {
  ballotRetryKey,
  coarseMillis,
  hashCandidateId,
  HEX64,
  maskReceipt,
  openSealedJson,
  sealJson,
  receiptCommitment,
  sanitizeInput,
  stableStringify,
  timingSafeEqualString,
  toMillis
} from "../lib/crypto.js";
import * as ElectionMgmt from "../lib/election-management.js";
import { clearResolvedAlerts, createAlert } from "../lib/alerts.js";
import { invalidate, memo } from "../lib/cache.js";
import { makeRecoveryRecord, recoveryWrite, readVerifiedElectionRecovery } from "../lib/recovery-store.js";
import { getPublishedCandidatesPayload } from "./candidates.js";
import { getQrKeyring } from "./qr.js";
import { getUnifiedConfig, ensureScheduledClosure } from "./settings.js";
import { checkRateLimitKV, getClientIp, isAdminRequest, logAdminAction, requireAdminKey, requireAuth, requireRole, requireSuperAdmin, verifyCSRF } from "../middleware/auth.js";

const SHARD_COUNT = 64;
const QUEUE_MAX_ACTIVE = 70;
const RECOVERY_TTL_MS = 15 * 60 * 1000;
const MULTI_POSITIONS = ["rep7", "rep8", "rep9", "rep10", "rep11", "rep12"];

const POSITION_TITLES = {
  president: "President",
  vp: "Vice President",
  secretary: "Secretary",
  treasurer: "Treasurer",
  auditor: "Auditor",
  pio: "P.I.O",
  protocol: "Protocol Officer",
  rep7: "Grade 7 Representative",
  rep8: "Grade 8 Representative",
  rep9: "Grade 9 Representative",
  rep10: "Grade 10 Representative",
  rep11: "Grade 11 Representative",
  rep12: "Grade 12 Representative"
};

function getPositionTitle(pos) {
  return POSITION_TITLES[pos] || pos;
}

function getAllowedRepPositionForGrade(grade) {
  const g = parseInt(String(grade), 10);
  if (!Number.isFinite(g)) return null;
  if (g >= 7 && g <= 11) return `rep${g + 1}`;
  return null;
}

async function validateSelections(env, selections, grade, staticDoc) {
  const candidateMap = staticDoc?.payload || {};
  if (Object.keys(candidateMap).length === 0) {
    throw new Error("Candidate cache unavailable");
  }

  const hashLookup = {};
  for (const [pos, opts] of Object.entries(candidateMap)) {
    hashLookup[pos] = {};
    for (const c of opts || []) {
      if (c?.id) hashLookup[pos][c.hash || hashCandidateId(env, c.id)] = c.id;
    }
  }

  for (const pos of Object.keys(selections)) {
    if (!Object.prototype.hasOwnProperty.call(candidateMap, pos)) {
      throw new Error(`Invalid position ${pos}`);
    }
  }

  const allowedRepPosition = getAllowedRepPositionForGrade(grade);
  const validated = {};
  const missingPositions = [];

  for (const [position, options] of Object.entries(candidateMap)) {
    const hasCandidates = Array.isArray(options) && options.length > 0;
    const isRepPosition = MULTI_POSITIONS.includes(position);

    if (isRepPosition && (!allowedRepPosition || position !== allowedRepPosition)) {
      if (selections[position] !== undefined) {
        throw new Error(`Grade ${grade} voters are not authorised to vote for ${getPositionTitle(position)}.`);
      }
      continue;
    }

    if (hasCandidates && selections[position] === undefined) {
      missingPositions.push(getPositionTitle(position));
      continue;
    }
    if (selections[position] === undefined) continue;

    const selected = selections[position];
    const selectedArray = (Array.isArray(selected) ? selected : [selected]).map((s) => String(s).trim());

    if (selectedArray.length === 0) throw new Error(`Please vote for ${getPositionTitle(position)}.`);
    if (!isRepPosition && selectedArray.length > 1) {
      throw new Error(`Multiple selections are not allowed for ${getPositionTitle(position)}.`);
    }
    if (selectedArray.length > options.length) {
      throw new Error(`Too many selections for ${getPositionTitle(position)}.`);
    }
    if (new Set(selectedArray).size !== selectedArray.length) {
      throw new Error(`Duplicate selections for ${getPositionTitle(position)}.`);
    }
    if (isRepPosition) {
      const requiredCount = options.length >= 2 ? 2 : 1;
      if (selectedArray.length !== requiredCount) {
        throw new Error(`Please vote for ${getPositionTitle(position)} (${requiredCount} candidate${requiredCount > 1 ? "s" : ""}).`);
      }
    }

    const resolved = selectedArray.map((sel) => {
      if (!HEX64.test(sel)) throw new Error(`Tampered selection detected for ${position}`);
      const match = hashLookup[position]?.[sel];
      if (!match) throw new Error(`Invalid candidate for ${position}`);
      return match;
    });

    validated[position] = isRepPosition ? resolved : resolved[0];
  }

  if (missingPositions.length > 0) {
    throw new Error(`Please vote for ${missingPositions.join(", ")}.`);
  }
  return validated;
}

export function verifyVotesArray(votes) {
  if (!votes || votes.length === 0) {
    return { valid: true, message: "No votes to verify", totalVotes: 0, invalidCount: 0, firstInvalidIndex: -1 };
  }
  const ordered = [...votes].sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  const shardPrevHashes = {};
  let index = 0;
  let invalidCount = 0;
  let firstInvalidIndex = -1;

  for (const vote of ordered) {
    const shardKey = vote.shardId || "LEGACY_SINGLE_CHAIN";
    const expectedPrev = shardPrevHashes[shardKey] || (vote.shardId ? `GENESIS_${vote.shardId}` : "GENESIS");
    if (vote.prevHash !== expectedPrev) {
      invalidCount++;
      if (firstInvalidIndex === -1) firstInvalidIndex = index;
    } else {
      const payloadToHash = vote.type === "REVOCATION"
        ? `REVOKE:${vote.targetReceipt}:${vote.prevHash}`
        : vote.receipt + vote.prevHash + stableStringify(vote.selections || {});
      const expectedHash = crypto.createHash("sha256").update(payloadToHash).digest("hex");
      if (vote.hash !== expectedHash) {
        invalidCount++;
        if (firstInvalidIndex === -1) firstInvalidIndex = index;
      }
    }
    shardPrevHashes[shardKey] = vote.hash;
    index++;
  }

  return {
    valid: invalidCount === 0,
    totalVotes: index,
    invalidCount,
    firstInvalidIndex,
    message: invalidCount === 0
      ? `Hash chain integrity verified across ${Object.keys(shardPrevHashes).length} shard(s)`
      : `Hash chain broken at ${invalidCount} position(s)`
  };
}

// Legacy write helper intentionally disabled until a complete mutation fence exists.
export async function rebuildAggregates(env) {
  throw new Error("RESULT_WRITE_FENCE_REQUIRED");
}

export function registerVotingRoutes(app) {
  app.get("/vote/status", requireAuth, requireRole("voter"), async (c) => {
    const u = c.get("user");
    const snap = await firestoreGet(c.env, `voters/${u.uid}`);
    c.header("Cache-Control", "no-store");
    const scope = await requireElectionScope(c.env);
    if (!sessionMatchesElection(u,scope.electionId) || u.isMockElection === true) return c.json({error:"Election session changed. Sign in again.",code:"ELECTION_SESSION_CHANGED"},409);
    const state = participation(snap, scope.electionId);
    if (state === "UNCLASSIFIED") return c.json({ error: "Legacy participation requires reconciliation.", code: "PARTICIPATION_UNCLASSIFIED" }, 409);
    return c.json({ recorded: state === "VOTED", participation: state, electionId: scope.electionId });
  });

  app.post("/vote/recovery", requireAuth, requireRole("voter"), verifyCSRF, async (c) => {
    c.header("Cache-Control", "no-store");
    const u = c.get("user");
    if (!sessionMatchesElection(u, u?.electionId) || u.isMockElection === true) return c.json({ error: "Election session changed.", code: "ELECTION_SESSION_CHANGED" }, 409);
    if ((await checkRateLimitKV(c.env, `receipt:${u.electionId}:${u.uid}`, 10, 60)).limited) return c.json({ error: "Too many recovery attempts." }, 429);
    const result = await readVerifiedElectionRecovery(c.env, { electionId: u.electionId, voterId: u.uid });
    if (result.status === "SESSION_CHANGED") return c.json({ error: "Election session changed.", code: "ELECTION_SESSION_CHANGED" }, 409);
    if (result.status === "UNCLASSIFIED") return c.json({ error: "Legacy participation requires reconciliation.", code: "PARTICIPATION_UNCLASSIFIED" }, 409);
    return c.json(result);
  });

  app.get("/voter/submit-token", requireAuth, requireRole("voter"), (c) => {
    const u = c.get("user");
    const win = Math.floor(Date.now() / (10 * 60 * 1000));
    const submitToken = crypto.createHmac("sha256", c.env.JWT_SECRET).update(`${u.jti}:${win}`).digest("hex");
    return c.json({ submitToken });
  });

  app.post("/vote", requireAuth, requireRole("voter"), verifyCSRF, async (c) => {
    const u = c.get("user");
    const rl = await checkRateLimitKV(c.env, `vote:${u.uid || getClientIp(c)}`, 10, 60);
    if (rl.limited) return c.json({ error: "Too many vote submission attempts. Please wait a moment." }, 429);

    const scope = await requireElectionScope(c.env).catch(() => null);
    if (!scope) return c.json({ error: "Election identity unavailable.", code: "ELECTION_ID_UNAVAILABLE" }, 503);
    if (!sessionMatchesElection(u,scope.electionId)) return c.json({error:"Election session changed. Sign in again.",code:"ELECTION_SESSION_CHANGED"},409);
    const control = await readElectionControl(c.env, scope).catch(() => null);
    if (!control || control.mode !== "OPEN") return c.json({ error: "Election control is not open.", code: "ELECTION_CONTROL_UNAVAILABLE" }, 409);
    const unifiedConfig = await getUnifiedConfig(c.env,{scope});
    if (unifiedConfig.electionId !== scope.electionId || unifiedConfig.configVersion !== (scope.configVersion ?? 1)) return c.json({ error: "Election configuration changed. Retry." }, 409);
    if (u?.isMockElection === true || unifiedConfig.operational.isMockElection === true) {
      return c.json({ error: "Live voting disabled during mock election." }, 403);
    }

    const { selections, timestamp, nonce, candidateVersion } = await c.req.json().catch(() => ({}));
    if (!selections || typeof selections !== "object") return c.json({ error: "Invalid ballot format." }, 400);
    if (typeof timestamp !== "number" || Math.abs(Date.now() - timestamp) > 600_000) {
      return c.json({ error: "Request expired. Please check your device clock." }, 400);
    }
    if (!nonce || typeof nonce !== "string" || nonce.length < 20) return c.json({ error: "Invalid security nonce." }, 400);

    const hashedLVN = u.uid;
    const grade = String(u.grade);
    const [activeSess, voter] = await Promise.all([
      rtdbGet(c.env, `activeSessionsByElection/${scope.electionId}/${hashedLVN}`).catch(() => null),
      firestoreGet(c.env, `voters/${hashedLVN}`)
    ]);
    if (!voter) return c.json({ error: "Voter not found." }, 404);
    if (String(voter.grade) !== grade) return c.json({error:"Voter grade changed. Sign in again."},409);

    const authoritativeExpiresAtMs = activeSess && Number.isFinite(Number(activeSess.sessionExpiresAtMs))
      ? Number(activeSess.sessionExpiresAtMs)
      : Number(u.sessionExpiresAtMs);

    const preAuth = ElectionMgmt.authorizeBallotSubmission({
      config: unifiedConfig,
      voter: { exists: true, grade, hasVoted: false, isTrap: voter.isTrap === true, isMissed: voter.isMissed === true && voter.missedElectionId === scope.electionId },
      session: { expiresAtMs: authoritativeExpiresAtMs, isMockElection: u?.isMockElection === true },
      submissionMode: "OFFICIAL",
      nowMs: Date.now()
    });
    if (!preAuth.allowed) return c.json({ error: preAuth.error, code: preAuth.code }, preAuth.status);

    const candidateSnapshot = await firestoreGet(c.env, "app_config/candidates_static");
    if (!isBoundCandidateSnapshot(candidateSnapshot, scope.electionId) || !candidateSnapshot._updateTime) return c.json({ error: "Publish candidates for this election before voting.", code: "CANDIDATE_SCOPE_UNVERIFIED" }, 409);
    if (candidateVersion != null && candidateVersion !== candidateSnapshot.candidateVersion) {
      return c.json({ error: "The candidate list changed. Reload the ballot.", code: "CANDIDATE_VERSION_CHANGED" }, 409);
    }
    let validatedSelections;
    try {
      validatedSelections = await validateSelections(c.env, selections, grade, candidateSnapshot);
    } catch (err) {
      return c.json({ error: err.message }, 400);
    }

    const canonicalSelections = stableStringify(validatedSelections);
    const retryKey = ballotRetryKey(c.env, hashedLVN, canonicalSelections);

    const state = participation(voter, scope.electionId);
    if (state === "UNCLASSIFIED") return c.json({ error: "Legacy participation requires reconciliation.", code: "PARTICIPATION_UNCLASSIFIED" }, 409);
    if (state === "VOTED") {
      const saved = await readVerifiedElectionRecovery(c.env, { electionId: scope.electionId, voterId: hashedLVN, ballotKey: retryKey });
      if (saved.status === "SESSION_CHANGED") return c.json({ error: "Election session changed.", code: "ELECTION_SESSION_CHANGED" }, 409);
      if (saved.status === "CONFIRMED") return c.json({ success: true, receipt: saved.receipt, hash: saved.hash, shardId: saved.shardId, replayed: true });
      return c.json({ error: "Already voted.", code: "ALREADY_VOTED" }, 403);
    }

    if (unifiedConfig.operational.isQueue === true && c.env.ENABLE_SCOPED_QUEUE !== "true") return c.json({error:"Queue activation has not been validated.",code:"ELECTION_QUEUE_SCOPE_REQUIRED"},503);
    if (unifiedConfig.operational.isQueue === true && !u.queueBypass) {
      const ticket=await readQueueStatus(c.env,{electionId:scope.electionId,grade,uid:hashedLVN}).catch(()=>null);
      if(ticket?.status!=="active")return c.json({error:"Please wait for your turn.",code:"QUEUE_NOT_ADMITTED"},403);
    }

    const shardId = `chain_${scope.electionId}_shard_${String(crypto.randomInt(SHARD_COUNT)).padStart(2, "0")}`;
    let chainDoc = await firestoreGet(c.env, `_meta/${shardId}`);
    const receipt = crypto.randomBytes(32).toString("hex");
    const nowMs = Date.now();
    if (!voter._updateTime) return c.json({ error: "Voter version unavailable." }, 503);

    let committed, currentHash;
    for (let attempt = 0; attempt < 3; attempt++) {
      const prevHash = chainDoc?.hash || `GENESIS_${shardId}`;
      const sequence = Number(chainDoc?.count || 0) + 1;
      currentHash = crypto.createHash("sha256").update(receipt + prevHash + canonicalSelections).digest("hex");
      const recovery = makeRecoveryRecord(c.env, { electionId: scope.electionId, voterId: hashedLVN, ballotKey: retryKey,
        receipt, hash: currentHash, shardId, expiresAtMs: nowMs + RECOVERY_TTL_MS });
      try {
        committed = await firestoreCommit(c.env, [
          recoveryWrite(c.env, scope.electionId, hashedLVN, recovery),
          ballotAggregateWrite(c.env, {grade, selections: validatedSelections}, 1),
          ...ballotControlGuards(c.env, scope, control),
          candidatePointerGuard(c.env, candidateSnapshot),
          buildSetWrite(
            c.env,
            `voters/${hashedLVN}`,
            { hasVoted: true, votedElectionId: scope.electionId, votingStatus: "VOTED", integrityStatus: "VALID", assistedVoted: false, votedAtMs: coarseMillis(nowMs), ballotCommit: receiptCommitment(c.env, hashedLVN, receipt) },
            { merge: true, currentDocument: { updateTime: voter._updateTime } }
          ),
          buildSetWrite(
            c.env,
            `votes/${receipt}`,
            { electionId: scope.electionId, candidateVersion: candidateSnapshot.candidateVersion, selections: validatedSelections, grade, createdAtMs: nowMs, receipt, shardId, hash: currentHash, prevHash, sequence },
            { merge: false, currentDocument: { exists: false } }
          ),
          buildSetWrite(
            c.env,
            `_meta/${shardId}`,
            { electionId: scope.electionId, hash: currentHash, count: sequence, updatedAtMs: nowMs },
            { merge: true, currentDocument: chainHeadPrecondition(scope.electionId, shardId, chainDoc) }
          )
        ]);
        break;
      } catch (error) {
        if (!["ALREADY_EXISTS", "FAILED_PRECONDITION", "ABORTED", "NOT_FOUND"].includes(error.status)) throw error;
        if (attempt === 2) break;
        // The other preconditions stay fixed. A retry can rebase only the append.
        const updatedHead = await firestoreGet(c.env, `_meta/${shardId}`);
        if (!updatedHead || updatedHead._updateTime === chainDoc?._updateTime) break;
        chainDoc = updatedHead;
      }
    }
    if (!committed) {
      return c.json({ error: "Concurrent or duplicate ballot submission detected. Please retry.", code: "BALLOT_COMMIT_CONFLICT" }, 409);
    }

    c.executionCtx.waitUntil(measureBackground('/vote', async () => {
      const postTasks = [
        publishVoterProjection(c.env, hashedLVN, committed.commitTime, { electionId: scope.electionId, hasVoted: true, isMissed: false, integrityStatus: "VALID", updatedAt: coarseMillis(nowMs) }).catch(() => {}),
        rtdbRemove(c.env, `activeSessionsByElection/${scope.electionId}/${hashedLVN}`).catch(() => {})
      ];
      if (unifiedConfig.operational.isQueue === true) {
        postTasks.push(mutateQueue(c.env,{electionId:scope.electionId,grade,uid:hashedLVN,action:"release"}).catch(()=>{}));
      }
      await Promise.all(postTasks);
    }));
    invalidate("dashboard:");
    invalidate("pubrec:");

    return c.json({ success: true, receipt, hash: currentHash, shardId, replayed: false });
  });

  app.get("/dashboard", async (c) => {
    c.header("Cache-Control", "no-store");
    const authorized = c.req.query("public") !== "1" && await isAdminRequest(c);
    if (!authorized) return c.json(await loadPublicResults(c.env));
    const scope = await requireElectionScope(c.env);
    const isLive = scope.isLive === true && scope.isPaused !== true;
    const aggregate = await memo(`dashboard:admin:${c.env.FIREBASE_PROJECT_ID}:${scope.electionId}:${scope._updateTime}`, 20_000, async () => {
      const raw = await firestoreGet(c.env, "aggregates/dashboard");
      const saved = projectAggregate(raw, raw?.aggregateCatalog);
      if (!isLive) return saved;
      const conditions = [["votedElectionId", "==", scope.electionId], ["hasVoted", "==", true]];
      const [total, voted, grades] = await Promise.all([
        firestoreCount(c.env, "voters"),
        firestoreCount(c.env, "voters", conditions),
        Promise.all(Object.entries(saved?.electionId === scope.electionId ? saved.stats?.grades || {} : {}).map(async ([grade, data]) => [
          grade, { ...data, voted: await firestoreCount(c.env, "voters", [...conditions, ["grade", "==", grade]]) }
        ])).then(Object.fromEntries)
      ]);
      return { electionId: scope.electionId, stats: { total, voted, grades, percentage: (total ? voted / total * 100 : 0).toFixed(1) },
        leaderboard: saved?.electionId === scope.electionId ? saved.leaderboard : {}, updatedAtMs: Date.now() };
    }, { allowStaleOnEmergency: false, scaleWithBudget: false });
    return c.json(selectInternalDashboard({ authorized, electionId: scope.electionId, aggregate, isLive }));
  });

  app.get("/public-receipts", async (c) => {
    const rl = await checkRateLimitKV(c.env, `pubrec:${getClientIp(c)}`, 20, 60);
    if (rl.limited) return c.json({ error: "Too many requests. Please slow down." }, 429);

    const requestedLimit = Number.parseInt(c.req.query("limit") || "", 10);
    const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 50, 1), 100);
    const cursor = c.req.query("cursor") || null;
    const { electionId } = await requireElectionScope(c.env);
    const cursorData = cursor?.length <= 512 ? openSealedJson(c.env, cursor) : null;
    let start = null;
    if (cursorData?.kind === "public-receipt-page" && Number.isSafeInteger(cursorData.createdAtMs) &&
        /^(?:revoke_)?[a-f0-9]{64}$/.test(cursorData.id)) {
      if (cursorData.electionId !== electionId) {
        return c.json({ code: "ELECTION_SESSION_CHANGED", error: "Election changed. Reload the public ledger." }, 409);
      }
      start = cursorData;
    } else if (cursor) {
      return c.json({ code: "RECEIPT_CURSOR_INVALID", error: "Reload the public ledger from the first page." }, 400);
    }

    const where = [["electionId", "==", electionId]];
    const cacheKey = `pubrec:${c.env.FIREBASE_PROJECT_ID}:${electionId}:${limit}:${start ? start.createdAtMs + ":" + start.id : "first"}`;
    const page = await memo(cacheKey, 15_000, () => firestoreRunQuery(c.env, "votes", {
      where, orderBy: [["createdAtMs", "ASCENDING"], ["__name__", "ASCENDING"]], limit,
      ...(start ? { startAfter: [start.createdAtMs], startAfterDocument: `votes/${start.id}` } : {})
    }));
    const sliceDocs = page.filter(vote => vote.electionId === electionId);
    const receipts = sliceDocs.map(data => {
      const ms = toMillis(data.createdAtMs || data.createdAt);
      const receipt = maskReceipt(c.env, data.receipt);
      return {
        receiptMask: receipt.mask,
        receiptHash: receipt.hash,
        timestamp: ms ? new Date(ms).toISOString() : null,
        blockHash: data.hash,
        prevBlockHash: data.prevHash,
        sequence: data.sequence
      };
    });
    const last = sliceDocs.at(-1);
    const nextCursor = receipts.length === limit && Number.isSafeInteger(last.createdAtMs) && /^(?:revoke_)?[a-f0-9]{64}$/.test(last._docId)
      ? sealJson(c.env, { kind: "public-receipt-page", electionId, createdAtMs: last.createdAtMs, id: last._docId })
      : null;
    const totalRecords = !cursor ? await memo(`pubrec:count:${c.env.FIREBASE_PROJECT_ID}:${electionId}`, 30_000, () => firestoreCount(c.env, "votes", where).catch(() => null)) : null;
    // No public chain certification from a historical or differently scoped summary.
    c.header("Cache-Control", "no-store");
    return c.json({
      electionId,
      receipts,
      pageSize: receipts.length,
      ...(totalRecords != null ? { totalRecords } : {}),
      nextCursor,
      pageIntegrity: crypto.createHash("sha256").update(JSON.stringify(receipts.map((r) => r.blockHash))).digest("hex")
    });
  });

  app.post("/verify-receipt", async (c) => {
    const rl = await checkRateLimitKV(c.env, `vrec:${getClientIp(c)}`, 30, 60);
    if (rl.limited) return c.json({ error: "Too many verification attempts" }, 429);

    const { receipt } = await c.req.json().catch(() => ({}));
    if (!receipt || typeof receipt !== "string" || !HEX64.test(receipt)) return c.json({ error: "Invalid receipt format" }, 400);
    const v = await firestoreGet(c.env, `votes/${receipt}`);
    if (!v || !validElectionId(v.electionId) || v.type === "REVOCATION") return c.json({ found: false, message: "Receipt not found in a classified election ledger" });
    const m = maskReceipt(c.env, v.receipt);
    const ms = toMillis(v.createdAtMs || v.createdAt);
    return c.json({
      found: true,
      electionId:v.electionId,
      verified: true, // Record lookup only; no full-chain or external certification.
      chainVerified: false,
      message: "Receipt record found. This lookup is not full ledger verification.",
      receiptMask: m.mask,
      timestamp: ms ? new Date(ms).toISOString() : null,
      blockHash: v.hash,
      prevBlockHash: v.prevHash,
      sequence: v.sequence,
      inclusionProof: crypto.createHash("sha256").update(receipt + v.hash).digest("hex")
    });
  });

  app.post("/verify-vote", async (c) => {
    const rl = await checkRateLimitKV(c.env, `vvote:${getClientIp(c)}`, 20, 60);
    if (rl.limited) return c.json({ error: "Too many verification attempts" }, 429);

    const { receipt, verificationCode } = await c.req.json().catch(() => ({}));
    if (typeof receipt !== "string" || typeof verificationCode !== "string" || !HEX64.test(receipt) || verificationCode.length > 64) {
      return c.json({ error: "Missing or invalid data" }, 400);
    }
    const v = await firestoreGet(c.env, `votes/${receipt}`);
    if (!v || !validElectionId(v.electionId) || v.type === "REVOCATION") return c.json({ found: false });
    const expected = crypto.createHash("sha256").update(receipt + stableStringify(v.selections || {})).digest("hex").substring(0, 12);
    return c.json({ found: true, contentMatches: timingSafeEqualString(expected, verificationCode.trim().toLowerCase()) });
  });

  app.get("/admin/verify-chain", requireAuth, requireRole("admin"), async (c) => {
    c.header("Cache-Control", "no-store");
    const snapshot = await loadChainSnapshot(c.env);
    const chain = verifyChainCompleteness(snapshot);
    return c.json({ ...chain, valid: chain.chainVerified, totalVotes: chain.currentCount, invalidCount: chain.issues.length, scopeComplete: chain.unclassifiedCount === 0, archivedLegacyBallots:snapshot.archivedLegacyBallots, snapshotReadTime: snapshot.readTime });
  });

  app.post("/admin/integrity-check", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    c.header("Cache-Control", "no-store");
    const snapshot = await loadReconciliationSnapshot(c.env);
    const report = reconcileSnapshot(snapshot);
    // No aggregate repair, publication, alert resolution or public certification here.
    await logAdminAction(c, "RUN_VOTE_INTEGRITY_CHECK", {
      electionId: report.electionId, snapshotReadTime: report.snapshotReadTime,
      status: report.status, chainStatus: report.chain.status, tallyStatus: report.tally.status,
      countsMatch: report.reconciliation.countsMatch
    });
    return c.json(report);
  });

  app.post("/admin/retally/preview", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    c.header("Cache-Control", "no-store");
    await ensureScheduledClosure(c.env);
    const snapshot = await loadReconciliationSnapshot(c.env,{includeFence:true});
    const assessment = assessResultOperation(snapshot, "retally");
    const electionClosed = isResultClosed(snapshot.scope,snapshot.control,snapshot.readTime);
    return c.json({...assessment,electionClosed,code:!electionClosed?"RESULT_ELECTION_NOT_CLOSED":assessment.evidenceEligible?"RESULT_PREVIEW_ELIGIBLE":"RESULT_EVIDENCE_INSUFFICIENT"});
  });
  async function guardedResultOperation(c, operation) {
    c.header("Cache-Control", "no-store");
    const body = await c.req.json().catch(() => ({}));
    try {
      validateResultRequest(operation,body,c.get("user")?.uid);
      await ensureScheduledClosure(c.env,null,{expectedElectionId:body.electionId});
      const response = await executeResultOperation(c.env,{operation,body,actor:c.get("user")?.uid});
      invalidate("dashboard:");
      return c.json(response);
    } catch (err) {
      if (err instanceof ResultOperationError) return c.json({success:false,applied:false,code:err.code,error:err.message},err.httpStatus);
      // A network failure after commit may have an unknown outcome. Do not claim rollback.
      console.error("[RESULT OPERATION]",operation,err?.status||err?.name||"ERROR");
      return c.json({success:false,code:"RESULT_OPERATION_UNCONFIRMED",error:"Result operation could not be confirmed. Check the current result state before retrying."},503);
    }
  }
  app.post("/admin/retally", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    return guardedResultOperation(c,"retally");
  });
  app.post("/admin/publish/results", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    return guardedResultOperation(c,"publish");
  });

  app.post("/admin/election/reset", requireAuth, requireRole("admin"), verifyCSRF, requireAdminKey, async (c) => {
    return c.json({success:false,code:"ELECTION_MAINTENANCE_REQUIRED",error:"Operation restricted until coordinated maintenance is implemented."},409);
  });

  app.post("/admin/privacy/scrub", requireAuth, requireSuperAdmin, verifyCSRF, async (c) => {
    return c.json({success:false,code:"ELECTION_MAINTENANCE_REQUIRED",error:"Operation restricted until coordinated maintenance is implemented."},409);
  });
}
