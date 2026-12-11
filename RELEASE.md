# E-Boto release candidate operations

Use the Worker rooted at `src/index.js`, the admin workspace at `/admin1` and the voting shell at `/vote` or `/vote1`. The backend archive includes the frontend under `frontend/` so the GitHub Actions workflow has the same files used in Chromium tests.

## First election on an empty database

Sign in to `/admin1` with an authorized Firebase Auth Super Admin account.
Select **Begin setup**, complete the institution profile, and select **Save and continue**.
The Worker then assigns the election ID and creates the election, its setup control and
profile in one commit. The wizard continues with election configuration. Voting stays
closed until the election is configured and explicitly opened.

If the Worker reports existing election evidence, inspect the remaining records before
retrying setup. Keep the existing election and use the established recovery or rotation
procedure when appropriate. The QR key epoch shown in QR key management identifies
key rotation independently of the election ID.

## Verification from the extracted backend archive

```sh
npm ci
npm test
npm run test:emulators
npx playwright install --with-deps chromium
npm run test:browser
npm run test:volume
npx wrangler deploy --dry-run --outdir ./dist
```

Use Node.js 24 and Java 21. The integration and load commands use `demo-eboto-integration` and loopback emulators. The test bridge rejects other Firestore projects and outbound hosts. Browser tests serve the application locally, intercept external requests, block service workers, and use fixture authentication and API responses. Save GitHub Actions reports from the isolated release workflow before accepting a deployment.

## Account configuration

Compare the Firebase project ID and RTDB location with the intended institution. Review the Google service account identity and its permissions for the Worker, the public Firebase SDK configuration, allowed frontend origins, Turnstile and administrator role claims. Keep private values in Worker secrets. Configure `ENVIRONMENT=production` and specify allowed origins explicitly.

| Area | Bindings and variables |
| --- | --- |
| Firebase service account | `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `FIREBASE_DATABASE_URL`, `FIREBASE_API_KEY` |
| Sessions and voting | `JWT_SECRET`, `CANDIDATE_SECRET`, `VOTE_SIGN_SECRET`, `LVN_SECRET`, `LVN_ENCRYPTION_KEY`, `TURNSTILE_SECRET`, `ADMIN_KEY` |
| Caching and backups | `EBOTO_CACHE`, `BACKUP_BUCKET`, `BACKUP_SECRET`, optional `BACKUP_ENCRYPTION_KEY` |
| Assisted QR vault | `QR_KEY_WRAP_SECRET` with at least 32 characters and optional `QR_KEY_VAULT=r2`. The default persistent vault is Firestore when a wrapping secret is available. |
| Ancillary services | Check EmailJS and AI settings only when those features are used. |

Preserve the installation's existing cryptographic secrets when upgrading. Changing them can invalidate voter identities, receipts, recovery records and stored keys. Use the institution's existing Firebase rules as the source of truth and compare them with the supplied Firestore rules before applying changes. The supplied RTDB rules in `tests/` are fixtures. Review live permissions for `status`, `alerts/active`, voter projections, `queueByElection` and `activeSessionsByElection`. Queue tickets, receipts, credential pointers, private keys and archive data require server-controlled access. Deploy the public receipt composite index and wait for its build before smoke testing.

## Legacy test data and new elections

1. Verify that the dataset is synthetic test data and that official voting has closed. A Super Admin previews legacy records in **Data Quality Check** and captures the source checksum. If the UI requires preparation for an elapsed test election, use the guarded close operation.
2. In a validated installation, enable `ENABLE_LEGACY_TEST_ARCHIVE=true` for the operation. Begin the archive with the preview checksum, copy the pending batches, verify staged copies and finalize. After an interruption, load saved archive status and resume the missing batches.
3. Clear archived test participation only after separate confirmation. Keep the copied and original ballots and chain heads. The archive manifest records exclusions used by baseline creation and reconciliation.
4. Start a new election from the closed scope. Confirm the previous election ID, verify the new ID and SETUP mode, then configure the schedule and publish the candidate slate. Run a practice election before opening official voting.
5. Leave `ENABLE_LEGACY_TEST_ARCHIVE` unset outside approved archival work.

## Queue and recovery

- Set `ENABLE_SCOPED_QUEUE=true` after validating RTDB permissions, queue limits and voter sessions on the target configuration. Queue status is authenticated and bound to the election, grade and voter. The existing cap is 70 active tickets per grade. Firestore guards voting eligibility and RTDB enforces ticket ordering with ETags.
- Set `ENABLE_OFFICIAL_QR_RECOVERY=true` only after validating the persistent key vault and scanner roles. Initialize and verify the active key through QR key management. Obtain the credential on the official ballot screen while online. The credential binds a voter device key and candidate version. Use the assigned scanner to inspect and confirm the package. If a credential was replaced or the candidate version changed, return the voter to an authenticated ballot screen for a fresh package.
- Temporary ordinary receipts expire after 15 minutes. Assisted receipt TTL follows QR security settings. After an interrupted submission, reopen the same session and check receipt recovery before attempting another submission. A recorded ballot may remain confirmed after its temporary receipt expires. The 15-minute scheduled handler removes expired receipt records in batches of up to 50.
- The optional R2 receipt mirror is enabled only by `ENABLE_RECEIPT_R2_MIRROR=true`. Use a private bucket and set an expiration rule scoped to `receipt_recovery/` if enabled. Confirm the rule against the longest allowed receipt TTL and review backup and key-vault prefixes separately. Inspect both `r2.dev` and custom-domain settings for every bucket that previously served results. [R2 object lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) · [R2 public access](https://developers.cloudflare.com/r2/buckets/public-buckets/)

## Integrity, publication and rollback

1. Close official voting and confirm the current election ID. Run a manual integrity check to inspect chain, candidate provenance, voter participation and tally evidence.
2. Run **Re-tally** with `RE-TALLY RESULTS` to rebuild internal totals from guarded evidence. Confirm public publication separately with `PUBLISH RESULTS`. If a mutation conflicts, refresh current evidence before issuing a new command.
3. Verify the public results page and masked receipt pagination. The application serves publications from guarded Firestore versions. A previously exposed R2 URL, domain or cached copy requires separate account verification.
4. Store the previous Worker version, frontend build and compatible rules and indexes before rollout. Stage the Worker and frontend together. Perform a controlled smoke test in a separate demo election. On failure, pause official voting via the admin controls, preserve current election records and revert to the compatible application release. Reconcile receipts and ledger evidence before reopening.
5. The investigative backup excludes the voter roster and its ownership commitments. Generic live restore, purge and destructive reset remain disabled. Use guarded re-tally for aggregate repair. A full data recovery requires an independently reviewed recovery procedure and an isolated restore target.

## Release acceptance

Record the GitHub Actions run, deployed rules check, installed Worker version, scheduled invocation, R2 access and lifecycle settings, controlled smoke results and post-rollout Firebase usage. Compare production billing and Worker metrics with the emulator report before accepting production capacity or claiming savings. [Firestore billing](https://firebase.google.com/docs/firestore/pricing) · [Worker Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
