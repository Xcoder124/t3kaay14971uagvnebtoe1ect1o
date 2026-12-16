# COST-01 benchmark runner

From this directory use Node 24, Python 3.11+ and a POSIX shell. No package installation is needed.

    sha256sum -c SHA256SUMS
    sh check.sh
    node run.mjs run ../run-001
    node run.mjs verify ../run-001

The output directory must be new. Interrupted runs can leave only the journal. Never assume a missing response means a write did not happen. The SHA-256 manifest detects accidental edits when the manifest is trusted. Store a separate trusted copy before reset. No reset command is included.

The offline run replays December CB-001 through CB-004, checks provider comparison drift, and cross-checks the 50 archived ballots. CB-003 registration quantities from December remain unknown. A corrected read-only query on the ISO string field addedAt returned zero survivors. The earlier numeric addedAtMs query targeted the wrong field.

The separate registration exercise uses the /admin/voters/add handler body, sanitizer and registration deadline logic from uploaded source 0b4eac0. Authentication, middleware, cryptography, provider calls and database storage are substituted locally. CB-005 runs 50 contract checks. CB-006 runs six closure checks with injected dependencies. None of these exercises supplies billable usage. The archived counts are preserved separately. Pass a copy of registration.json as the last argument of the run command to change the synthetic plan.

## Batch sizing

With B equal batches, b names per batch and N existing voters, the registration handler enumerates B*N + b*B*(B-1)/2 prior voter documents when all names are new. The empty first list adds one internal estimated read. This excludes every other read, including the subsequent admin roster refresh. The 398-write batch bound comes from buildAdministrativeCommit reserving two of 400 entries. The runner limits trials to 1,000 synthetic records. Do not linearly scale import sessions across a growing roster or adopt a batch size as optimal without real latency and quota checks.

## Dedicated CB-003 only

This is a separate, mutating command. Use only an isolated test project and Worker with synthetic data, no production bindings, a verified starting roster, and an exclusive test window. Confirm the backend bindings independently. Naming and application responses alone cannot establish isolation. The existing test Worker and Firebase project are pinned as a pair by SHA-256. Other environments require a Worker URL of the form https://NAME-test.ACCOUNT.workers.dev and a distinct Google project ending in -test. It checks project identity, configuration version, election, mock flag, live flag and active sessions. It does not run automatically. The protocol was tested with injected responses only.

Create a private file outside this directory using this structure and substitute the dedicated environment's actual identifiers.

    {
      "base":"https://example-test.example.workers.dev",
      "projectId":"example-test",
      "environment":"dedicated-test",
      "syntheticOnly":true,
      "electionId":"TEST000001",
      "configVersion":1,
      "confirmRegistration":"example-test/TEST000001",
      "plan":{"batches":5,"batchSize":50,"grade":"11","section":"COSTTEST"}
    }

Use a locally authenticated gcloud identity with read access to the test audit collection and supply the test admin session through EBOTO_TEST_SESSION in the local process environment. Never commit credentials or send them in chat.

    node dedicated.mjs ../private.local.json ../trial-001 --register-synthetic

The journal records intent before submission, response counts, and verification against an uncached roster total and administrative audits. Confirm result.json and the eventsSha256 digest before preserving both files. The check is not an atomic transaction. Stop on any inconsistency and reconcile the test database before any new run. No automatic retries. Test writes remain in the dedicated database. The window includes observer traffic, so acquire matching provider data and account for verification reads separately. Automatic live provider matching is pending. Keep the original archived dataset unchanged.

The default starting count is zero. For an existing test roster, supply expectedRoster as the exact current integer count and confirmExistingRoster as the election ID followed by a slash and that count. A mismatch stops the trial. Registered excludes the initial roster. Full roster reads increase with the starting count.

## GitHub Actions

The workflow runs on pushes to development/cost-01-benchmark-runner and supports manual dispatch once present on the default branch. It uses read-only repository permissions and runs offline checks only. Artifacts expire after 30 days.

## Authenticated test dashboard

For the test-only Live CB-003 dashboard, see [installation and evidence checks](../live-cb003/README.md). This is a separate workflow from the legacy CLI adapter. Use one method per experiment.
