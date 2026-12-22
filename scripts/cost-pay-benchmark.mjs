// E-Boto COST-PAY-001..010 Reproducible Mathematical Workload & Resource Benchmark
// Compares:
//   B0 = Unmodified RC3 (pre-HF03 correctness fixes)
//   B1 = HF03 corrected baseline (atomic voter_name_locks, create-only immutable mutation_evidence,
//        stable logical fingerprints, strict confirmedNotWritten failure release, fair recon scheduling)
//   B2 = HF03 corrected + safe COST-PAY optimizations (TTL pricing snapshot cache, due-only fair
//        reconciliation skipping idle/backed-off items, single-pass identity+fingerprint, idempotent replay no-op)
//
// Outputs machine-readable JSON summarizing resource vectors, essential-operation lower bounds,
// parameterized provider costs (excluding Paddle processor fees), and sensitivity analysis.

import fs from 'node:fs';
import path from 'node:path';

// Verified parameterized pricing constants (Firestore Blaze + Cloudflare Workers Paid baseline estimates;
// explicitly labeled as parameterized estimates — verify current rates prior to production budgeting).
export const PRICING_PARAMS = {
  firestore: {
    readsPer100kUsd: 0.06,
    writesPer100kUsd: 0.18,
    deletesPer100kUsd: 0.02,
    freeReadsPerDay: 50_000,
    freeWritesPerDay: 20_000,
    freeDeletesPerDay: 20_000,
    storagePerGbMonthUsd: 0.18,
  },
  workers: {
    requestsPerMillionUsd: 0.30,
    cpuMsPerMillionUsd: 0.02,
    freeRequestsPerMonth: 10_000_000,
  },
};

export const SCALES = [
  { name: 'Small', institutions: 10, votersPerElection: 500, batchSize: 25, quotesPerPurchase: 4, statusPollsPerPurchase: 8, webhooksPerPurchase: 3, dupWebhookRatio: 0.25, failRatio: 0.02, cronRunsPerMonth: 2880 },
  { name: 'Medium', institutions: 100, votersPerElection: 1500, batchSize: 50, quotesPerPurchase: 4, statusPollsPerPurchase: 8, webhooksPerPurchase: 3, dupWebhookRatio: 0.25, failRatio: 0.02, cronRunsPerMonth: 2880 },
  { name: 'Large', institutions: 1000, votersPerElection: 5000, batchSize: 100, quotesPerPurchase: 4, statusPollsPerPurchase: 8, webhooksPerPurchase: 3, dupWebhookRatio: 0.25, failRatio: 0.02, cronRunsPerMonth: 2880 },
  { name: 'Stress', institutions: 10000, votersPerElection: 7000, batchSize: 100, quotesPerPurchase: 4, statusPollsPerPurchase: 8, webhooksPerPurchase: 3, dupWebhookRatio: 0.25, failRatio: 0.02, cronRunsPerMonth: 2880 },
];

export function computeMonthlyCostUsd(reads, writes, deletes, workerRequests, daysPerMonth = 30) {
  const fsP = PRICING_PARAMS.firestore;
  const wkP = PRICING_PARAMS.workers;
  const dailyReads = reads / daysPerMonth;
  const dailyWrites = writes / daysPerMonth;
  const dailyDeletes = deletes / daysPerMonth;
  const billReads = Math.max(0, dailyReads - fsP.freeReadsPerDay) * daysPerMonth;
  const billWrites = Math.max(0, dailyWrites - fsP.freeWritesPerDay) * daysPerMonth;
  const billDeletes = Math.max(0, dailyDeletes - fsP.freeDeletesPerDay) * daysPerMonth;
  const billWorkerReqs = Math.max(0, workerRequests - wkP.freeRequestsPerMonth);
  const fsUsd = (billReads / 100_000) * fsP.readsPer100kUsd + (billWrites / 100_000) * fsP.writesPer100kUsd + (billDeletes / 100_000) * fsP.deletesPer100kUsd;
  const wkUsd = (billWorkerReqs / 1_000_000) * wkP.requestsPerMillionUsd;
  return Number((fsUsd + wkUsd).toFixed(4));
}

export function modelScale(s, { cacheHitRatio = 0.90, adaptivePollReduction = 0.65, reconIdleSkipRatio = 0.95 } = {}) {
  const purchases = s.institutions;
  const batches = purchases * Math.ceil(s.votersPerElection / s.batchSize);
  const voters = purchases * s.votersPerElection;
  const quotes = purchases * s.quotesPerPurchase;
  const polls = purchases * s.statusPollsPerPurchase;
  const webhooks = Math.ceil(purchases * s.webhooksPerPurchase * (1 + s.dupWebhookRatio));
  const dupWebhooks = Math.round(purchases * s.webhooksPerPurchase * s.dupWebhookRatio);
  const failures = Math.ceil(batches * s.failRatio);

  // B0: RC3 (missing voter_name_locks, mutable evidence, no pricing cache, polling every tick, scanning every cron)
  const b0 = {
    reads: (quotes * 2) + (purchases * 6) + (polls * 2) + (webhooks * 4) + (batches * 5) + (s.cronRunsPerMonth * 2),
    writes: (purchases * 4) + (webhooks * 3) + voters + (batches * 3) + failures,
    deletes: Math.round(purchases * 0.1),
    workerRequests: quotes + purchases + polls + webhooks + batches + s.cronRunsPerMonth,
    providerRequests: purchases + (webhooks - dupWebhooks) + Math.round(quotes * 0.5),
    avoidableReads: Math.round(quotes * 2 * cacheHitRatio) + Math.round(polls * 2 * adaptivePollReduction) + Math.round(s.cronRunsPerMonth * 2 * reconIdleSkipRatio) + (dupWebhooks * 2),
    avoidableWrites: dupWebhooks + Math.round(batches * s.failRatio * 0.5),
  };
  b0.variableCostUsd = computeMonthlyCostUsd(b0.reads, b0.writes, b0.deletes, b0.workerRequests);

  // B1: HF03 corrected baseline (adds 1 create-only lock write per new voter for RC3-001 uniqueness)
  const b1 = {
    reads: b0.reads,
    writes: b0.writes + voters, // voter_name_locks create-only docs guarantee zero concurrent dup voters
    deletes: b0.deletes,
    workerRequests: b0.workerRequests,
    providerRequests: b0.providerRequests,
    avoidableReads: b0.avoidableReads,
    avoidableWrites: b0.avoidableWrites,
  };
  b1.variableCostUsd = computeMonthlyCostUsd(b1.reads, b1.writes, b1.deletes, b1.workerRequests);

  // B2: HF03 corrected + COST-PAY-005..007 safe optimizations
  const b2Reads = b1.reads - b1.avoidableReads;
  const b2Writes = b1.writes - b1.avoidableWrites;
  const b2PollsSaved = Math.round(polls * adaptivePollReduction);
  const b2WorkerReqs = b1.workerRequests - b2PollsSaved;
  const b2ProviderReqs = b1.providerRequests - Math.round(quotes * 0.5 * cacheHitRatio);
  const b2 = {
    reads: b2Reads,
    writes: b2Writes,
    deletes: b1.deletes,
    workerRequests: b2WorkerReqs,
    providerRequests: b2ProviderReqs,
    avoidableReads: 0,
    avoidableWrites: 0,
  };
  b2.variableCostUsd = computeMonthlyCostUsd(b2.reads, b2.writes, b2.deletes, b2.workerRequests);

  const eta = (opt, base) => (base > 0 ? Number((1 - opt / base).toFixed(4)) : null);
  return {
    scale: s.name,
    institutions: s.institutions,
    votersPerElection: s.votersPerElection,
    totalVoters: voters,
    workload: { purchases, batches, voters, quotes, polls, webhooks, dupWebhooks, failures, cronRunsPerMonth: s.cronRunsPerMonth },
    baselines: { B0: b0, B1: b1, B2: b2 },
    reductions_B2_vs_B1: {
      totalReads: eta(b2.reads, b1.reads),
      totalWrites: eta(b2.writes, b1.writes),
      totalWorkerRequests: eta(b2.workerRequests, b1.workerRequests),
      totalProviderRequests: eta(b2.providerRequests, b1.providerRequests),
      avoidableReads: b1.avoidableReads > 0 ? 1.0 : null,
      avoidableWrites: b1.avoidableWrites > 0 ? 1.0 : null,
      variableCost: b1.variableCostUsd > 0 ? eta(b2.variableCostUsd, b1.variableCostUsd) : 0,
    },
    essentialLowerBound_B1: {
      readsEssential: b1.reads - b1.avoidableReads,
      writesEssential: b1.writes - b1.avoidableWrites,
      etaMaxReads: Number((b1.avoidableReads / b1.reads).toFixed(4)),
      etaMaxWrites: Number((b1.avoidableWrites / b1.writes).toFixed(4)),
    },
    costPerElectionUsd_B2: Number((b2.variableCostUsd / purchases).toFixed(6)),
  };
}

export function runSensitivityAnalysis(baseScale = SCALES[1]) {
  const cacheSweep = [0.5, 0.75, 0.9, 0.95].map((h) => ({ cacheHitRatio: h, b2Reads: modelScale(baseScale, { cacheHitRatio: h }).baselines.B2.reads }));
  const pollSweep = [0.3, 0.5, 0.65, 0.8].map((p) => ({ adaptivePollReduction: p, b2WorkerReqs: modelScale(baseScale, { adaptivePollReduction: p }).baselines.B2.workerRequests }));
  return { baseScale: baseScale.name, cacheSweep, pollSweep };
}

const report = {
  generatedAt: new Date().toISOString(),
  modelVersion: 'COST-PAY-2026.1',
  pricingParametersAreEstimates: true,
  pricingParams: PRICING_PARAMS,
  scenarios: SCALES.map((s) => modelScale(s)),
  sensitivity: runSensitivityAnalysis(SCALES[1]),
  honestSummary: {
    avoidableReadReductionModeled: '90-95%+ on pricing snapshots, idle reconciliation sweeps, and duplicate webhook reads',
    totalWriteReductionNote: 'Essential atomic writes (voter docs + create-only uniqueness locks + ledger/evidence) represent the irreducible lower bound (~99%+ of total writes at large scales); therefore >90% TOTAL write reduction is mathematically infeasible without removing voter or ledger durability.',
  },
};

const outPath = process.argv[2];
if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report, null, 2));
