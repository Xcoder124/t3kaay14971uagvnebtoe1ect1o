# COST-01 validation decision · 17 December 2026

**Hold production deployment and formal baseline approval.** Continue in the separate test project. The integration evidence supports a staging rehearsal. It cannot establish provider cost or election readiness.

## Evidence by workload

| Benchmark | Evidence | Remaining limit |
|---|---|---|
| CB-001 | 12 internal reads across four scheduled events | Four Worker versions, partial provider coverage, unknown writes |
| CB-002 | 257 internal reads and two recorded writes | Historical workload denominator and background activity unresolved |
| CB-003 | Five 50-person batches added 250 voters. Roster rose from 51 to 301. | 784 estimated reads and 260 recorded writes cover batch requests. Reads grew from 56 to 257 per batch. Avoid linear extrapolation. |
| CB-004 | Five complete synthetic journeys, five ballots. Mean 19.4 reads, six writes and nine RTDB calls per journey | Within-run read sample SD 0.55. No independent replication across elections |
| CB-005 | Ten exception checks passed once each. Four ballots reconciled across the fixture | 60 reads, 24 writes and 17 RTDB calls exclude preparation and a separate QR pointer delete. Browser, optical scan and network interruption still need staging |
| CB-006 | One ballot in a six-person fixture. The second voter received HTTP 409 after scheduled closure. | Internal verification only. Public visibility and provider reconciliation remain open |

Historical windows and replacement trials are separate in [baseline.json](baseline.json). Never sum them. CB-004 through CB-006 ran local Hono against live isolated Firebase. Cloudflare Worker usage is inapplicable to those local requests. Fixtures remain in test storage. The deployed test election was checked in SETUP with mock enabled, voting off and 301 voters. The restored Worker served 100% of traffic.

## CB-006 evidence

[Journal](CB-006.json) covers 03:28:57.677–03:29:39.953 UTC. The runner invoked the scheduled closure handler after the real deadline and reread the persisted marker and CLOSED control. This does not test delivery by a deployed scheduler.

| Operation | Estimated reads | Recorded writes | RTDB requests |
|---|---:|---:|---:|
| CL-01 closure | 2 | 3 | 2 |
| CL-02 rejected vote | 3 | 0 | 0 |
| Internal re-tally | 15 | 2 | 0 |
| CL-04 chain | 5 | 0 | 0 |
| CL-05 integrity | 9 | 1 | 0 |
| Total | 34 | 6 | 2 |

The initial journey and second login add 23 reads, six writes and 13 RTDB requests. Fixture creation and independent reads are outside these meters. The re-tally and closure entries describe direct function calls. Their 200 markers indicate successful returns. The integrity report matched the chain, tally and aggregate. Independent checks verified ballot hashes, links, participants and dashboard counts across all three trials. No results were published. CL-03 public results and CL-06 provider attribution remain unverified. A single-ballot tally cannot predict the cost of a full recount.

## Release gates in order

1. Rotate the shared service account key and revoke any still-active shared access token. Use a fresh, least-privileged identity with Monitoring Viewer on the test project. The Google Monitoring retry returned HTTP 403 for all five metrics. Missing values remain unknown.
2. Repeat on dedicated staging Worker and Pages with synthetic data, separate quiet windows and versioned logs. Confirm scheduler delivery, intended hidden and published views in staging, optical QR and genuine response loss. Recover missing historical denominators or replace those runs. Record unrelated users and scheduled work.
3. Match complete provider intervals after ingestion. Reconcile the historical 290 internal versus 192 provider reads, registration differences and vote verify operations. Quantify background before subtraction. Repeat independent trials at representative roster sizes and report dispersion.
4. Verify applicable Spark, Singapore and Cloudflare Free allowances and pricing, model the complete election including idle time, retries and verification, then review quota headroom and monetary estimates. Freeze and approve the versioned dataset before optimization. Missing billing evidence cannot support a zero-cost conclusion.
