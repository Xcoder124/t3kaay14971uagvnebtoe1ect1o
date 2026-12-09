# E-Boto Cloudflare backend: cost optimization patch

## One-time deploy steps
1. `wrangler deploy` (cron is now `*/15 * * * *`).
2. R2 auto-expiry for recovery receipts (no cron needed):
   `npx wrangler r2 bucket lifecycle add eboto-immutable-backups --name recovery-1d --prefix receipt_recovery/ --expire-days 1`
3. Firebase RTDB rules: allow admin SDK/service account only for `deviceTracking` (same as `activeSessions`). No client access.
4. Delete the old `device_tracking`, `used_nonces`, `receipt_recovery` Firestore collections after deploy (optional).

## Changes
| Area | Before | After |
|---|---|---|
| KV rate-limit writes | 1 per /verify, /vote, /public-receipts, ... | 0 (memory); 1 per offender only when a limit trips |
| Google OAuth token KV reads | 1 per Firestore/RTDB call | ~0 (isolate memory, 45 min) |
| `getUnifiedConfig` | 3 reads per call (every /verify, /vote) | 3 reads per 5 s per isolate |
| Auth revoked-JTI check | 1 Firestore read per authed request | 0 for voters (KV + 30 s memo); admins still strict |
| Firestore writes / vote | used_nonces, voters, votes, receipt_recovery, _meta (+device_tracking at login) | voters, votes, _meta = 3 |
| device_tracking | Firestore write per voter | RTDB child write (no per-op quota) |
| receipt_recovery | Firestore doc + cron sweep | R2 object + lifecycle rule |
| /public-receipts | full `votes` collection read per call (4,000 reads) | `limit` reads, 15 s memo; chain status from last integrity check |
| Cron | every minute, ~7 ops | every 15 min; idle = config read + keyring tick; heavy work only while live / daily 03:00 UTC |
| Admin polling | every poll hits Firestore | 20 s memo, cleared on any /admin mutation |
| Security-log writes | one per event | same type+IP at most once/min |

## Security reasoning
- Double-vote safety is unchanged: `voters/{id}` is committed with an `updateTime` precondition and `hasVoted` check; `used_nonces` was redundant.
- Receipt recovery is written to R2 only by the request that won the atomic commit (after commit), so racing duplicates can't store a receipt that isn't in the ledger.
- `shared: true` limiter buckets (voter login, admin login, reauth) check a KV block key, so brute-force blocks apply across isolates; per-LVN lockout still uses KV on failures only.

## Trade-offs to know about
- Config cache: a close/open toggle can take up to 5 s to reach other isolates.
- Voter token revocation can lag up to ~60 s (KV propagation); admin/staff revocation is immediate.
- If the R2 put fails after a successful commit (rare), the voter still gets the receipt in the response; only the lost-response replay path is affected. It is logged.
- `/public-receipts` `chainValid` now reflects the last admin "integrity check"; run it periodically (or from your admin dashboard) so the public page stays fresh.

## Bugs found while patching
- `qr.js` and `ai.js` treated `checkRateLimitKV` as a boolean (it returns an object), so those limits never fired. Fixed.
- The per-vote `immutable_audit` write you listed does not exist in this code (only on reset and QR flows), so the real per-vote count was 5, now 3.
