# Live CB-003 • registration in the test admin dashboard

This is an opt-in **mutating** test. Each successful batch adds persistent synthetic grade 11 voters to COSTTEST. No cleanup or reset runs automatically. Use a test-only Worker with isolated Firebase, RTDB and other bindings. Do not enable this on a public election. Preserve any existing roster and audit records before testing.

## Install on the test environment

1. Use the Worker code on this branch. Leave the ordinary production Worker unchanged. The new endpoints are off unless the test Worker has a CB003_TEST_ELECTION environment variable equal to the exact active ten-character election ID. The project and RTDB origin must also match the approved test pair in src/lib/cb003.js. Remove the variable when finished. Do not set it globally in shared deployment configuration.
2. Use the separate admin frontend source. Run the following command at the repository root. Supply the existing public directory and a new, empty output path that does not exist yet.

       node tools/live-cb003/install.mjs /path/to/public /path/to/new-overlay

   Review the overlay, then copy its files over the matching pages in the test frontend build. Keep all other assets. It adds a single external script before the closing body of admin.html and/or admin1.html. It uses the page's existing API_URL, including the admin1 same-origin proxy. Never deploy the overlay alone as the entire frontend. The private admin HTML is outside this repository.
3. Sign in normally as an administrator. Open **Voters → Live CB-003 → Check test election**. The election must be in mock mode, not live, in SETUP or PAUSED, with registration allowed without overrides. The runner requires an empty active session map. Stale entries also block a trial. Resolve those through normal session management. No service account file, API token or copied cookie is required in the browser.
4. Review the roster, election and plan. The default adds one permanent record. For the 250-record experiment set five batches of 50, type ADD 250 and approve the confirmation. Only run one trial at a time. A pilot will change the next trial's starting count. Use an exclusive window and note other background traffic.
5. Save evidence before leaving. Verify the export locally.

       node tools/live-cb003/verify.mjs /path/to/CB-003-export.json

   This checks internal consistency, not authenticity or billing coverage. Compare the run ID and receipt numbers with admin_audit, and correlate server event IDs with Worker telemetry. Use the server preview timestamp through the final verifiedAtMs, allowing for provider bucket boundaries, when acquiring provider data. Keep preview and batch overhead separate. Never add this result to the historical CB-003 run.

## Scope and failure behavior

The Worker generates names and random credentials on the server. It shares the ordinary voter creation builder, encryption, full-roster scan, and election transaction guards. It avoids writing the shared section registry, creates synthetic records only and stores each receipt in the same atomic commit. The benchmark includes extra reads for session checks, previous receipts, the post-commit count and verification. It is a distinct workload from ordinary admin imports. UI totals are provisional. The budget engine never consumes these automatically.

A stopped or interrupted run is incomplete. An intent is saved in local browser storage before each batch. Reopen the same browser and use **Check last receipt** to check an ambiguous result without replaying writes. A missing receipt does not prove failure. Preserve the JSON and inspect the matching audit and roster before another attempt. An extra registration, revision change, missing audit, failed count or unsafe election state stops further batches. The Worker cannot guarantee exclusivity against out-of-band database edits. Use an isolated test window.

## Offline checks

Run node --test tests/live-cb003.test.mjs tests/cost-telemetry.test.mjs. The browser contract tests use Playwright and Chromium with intercepted requests. Run node tools/live-cb003/browser.cjs after installing them, optionally setting CHROME_PATH to the Chromium executable. The GitHub offline workflow never calls the live routes.

## Empty test session rollover

Run from the repository root with Node 24 and GOOGLE_APPLICATION_CREDENTIALS pointing to the authorized test project's service account file outside the repository. Keep the test system idle. Run `node tools/live-cb003/rollover.mjs OLD_ID EXPECTED_ROSTER_COUNT` for a read-only preview. Only for an approved rollover, append `--commit-empty-test` with the same original ID and count. This creates a new SETUP election with voting and mock mode off, archives the old setup and dashboard, resets wizard progress and records the service account in the audit log. It does not approve or publish results. Only use on closed unpublished test elections with no ballots and no active sessions. The RTDB session check is separate from the Firestore transaction.

If interrupted, check settings/electionStatus and election_baseline_archives/OLD_ID before any retry. If a successor exists, verify it and reconcile the RTDB projection through the application. Never retry with the successor ID. Use the Super Admin practice control for mock mode, then verify voting remains off.
