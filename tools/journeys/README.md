# CB-004 through CB-006 integration runs

The application routes execute in Hono on Node 24. The isolation adapter sends Firestore and RTDB requests to live test Firebase under a random cost_trials/<id> path. The runner creates a six-voter synthetic fixture with one candidate. Only that fixture has voting open. No deployed election configuration, existing accounts or real ballots are used. The fixture stores remain after the run and consume quota. Ephemeral signing and wrapping keys are discarded when the process exits.

The harness uses the official Turnstile test secret, local rate-limit fallback and a local synthetic adviser session. There is no deployed Worker, Pages UI, physical QR scanner, production CAPTCHA, KV or R2 in these measurements. The supplied QR client runs in Node WebCrypto with its in-memory backend. Expiry uses an expired fixture session. Interruption discards a committed response before reading the body. These are integration checks. They cannot establish production latency, provider billing or a complete cost baseline.

## Reproduction

From the repository root, with Hono installed, use the following offline checks.

    node --test tools/journeys/*.test.mjs
    node tools/journeys/summarize.mjs tools/journeys/CB-00{4,5,6}.json

For a new authorized live Firebase trial set GOOGLE_APPLICATION_CREDENTIALS to the test service account file outside the repository. Each invocation creates independent persistent records. Use new filenames and separate time windows. Substitute CB-005 or CB-006 for the other suites. CB-006 uses a local synthetic administrator and a 30-second deadline. Slow setup can invalidate the trial.

    node tools/journeys/run.mjs CB-004 trial.json > trial.log
    node tools/journeys/collect.mjs trial.json trial.log checked.json
    node tools/journeys/verify-live.mjs checked.json

Keep logs private. The collector joins background telemetry by parent event ID. The independent verifier rereads ballot hashes, links, voter flags, aggregate counts and shard heads. Offline summaries validate internal consistency only. Run setup, before/after counts and separate verification consume additional resources outside the per-route estimates. Counts exclude Firestore verify operations and deletes. Successful QR redemption also consumes one temporary credential pointer by conditional delete.

## December 17, 2026 results (UTC)

CB-004 ran from 03:17:46 to 03:18:27 in 2d29885947. Five distinct synthetic voters completed settings retrieval, authentication, candidate retrieval, initial status, submission, final status and logout. Five unique ballots were independently verified. The 35 foreground calls plus five background tasks used an estimated 97 Firestore reads, 30 recorded writes and 45 RTDB requests. The average was 19.4 reads, 6 writes and 9 RTDB requests per completed journey.

CB-005 ran from 03:21:31 to 03:22:13 in 771b59fa71. All ten checks passed. Four ballots were independently verified, comprising one preparation vote and one each for EX-05, EX-06 and EX-07. Both suites matched participant counts, dashboard, hashes, chain links and shard heads. The shared election stayed in practice with live voting off and 301 voters.

| Scenario | Verified outcome | Estimated reads | Recorded writes | RTDB requests |
|---|---|---:|---:|---:|
| EX-01 Incorrect code | 401 | 3 | 1 | 1 |
| EX-02 Unknown fixture | 401 | 3 | 0 | 1 |
| EX-03 Already voted | 403 | 3 | 1 | 1 |
| EX-04 Expired session | 403 | 4 | 0 | 1 |
| EX-05 Replay | Same receipt and hash, one ballot | 14 | 5 | 5 |
| EX-06 Response lost | Recovered confirmation | 10 | 5 | 4 |
| EX-07 Valid QR | Confirmed once | 15 | 9 | 3 |
| EX-08 Duplicate QR | Rejected, no extra vote | 6 | 1 | 0 |
| EX-09 Invalid QR | Invalid format | 1 | 1 | 0 |
| EX-10 Logout | Session reuse rejected | 1 | 1 | 1 |
| Scenario total | 10 passed | 60 | 24 | 17 |
| Preparation routes only | Separate | 34 | 7 | 28 |

Google Monitoring returned HTTP 403. Provider totals cannot be attributed from these counters. The earlier historical 607 reads and 250 writes have a different measurement scope. Four separate preliminary fixtures remain outside these results. They stopped at a missing dashboard (2b24dca5b8), snapshot routing (0d3fdfe1fb), missing QR initialization (88fc090d36) and isolated credential consumption (740ad4401b). These attempts and setup also consumed quota. Do not attribute all project traffic during these minutes to successful trials.

## Planning calculator

    node tools/journeys/budget.mjs '{"journeys":250}'

The sample projects 4,850 reads, 1,500 writes and 2,250 RTDB requests. Use disjoint blocks only. EX-05 and EX-06 already include the initial submission. EX-10 already includes logout. Adding them to the same full journey would double-count steps. Each exception has only one successful observation. These figures are provisional and exclude QR optical scanning, key provisioning, synthetic setup, independent verification and unrelated users.

## Scheduled closure and qualification

[Final validation decision](FINALIZATION.md) · [Provisional dataset](baseline.json)

Regenerate with `node tools/journeys/baseline.mjs`. The decision is a fixed hold for this evidence revision. A new qualification review is required to change it.
