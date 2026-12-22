# PAYWALL-PREHOST-001

Use a new directory with Node 24 LTS, npm 11, Java 21 and Chromium. Set CHROMIUM_PATH to the absolute Chromium executable if it is outside the default Linux path and Playwright cache. Use a clean shell without cloud credentials, billing overrides or deployment files. The supplied lockfile pins the full dependency tree. Node and Java must be on PATH. The Firebase CLI downloads the two local emulator JARs on first use. FIREBASE_EMULATORS_PATH can point to an existing emulator cache.

Run these lines from the extracted application root in Bash or PowerShell. Keep the source unchanged. The harness starts fresh loopback emulators on 18222 and 19222 under demo-eboto-integration and resets their demo data between suites. Reserve 14400, 14500 and 9150 as well. Never point this runner at a shared emulator. If a port is occupied, close your own prior test process or choose a clean machine.

```
npm ci --ignore-scripts --no-audit --no-fund
node prehost/run.mjs check
node prehost/run.mjs full
```

Full runs all top-level test files with installed Hono, then account, finance, workerd, browser, bench and model. It fails on a nonzero child exit. Read observations only after the corresponding successful completion. The check command tests local-only policy, file digests, pinned package versions and runtime prerequisites. The emulator command verifies its assigned hosts. Raw measurement files appear in observations. The 500-purchase arms can take several minutes. No real accounts are needed. The test transport controls Firebase identity lookup, Google authorization, FX, PPP and Paddle. The only data transport goes to loopback. The real Hono middleware, billing adapter, workerd handlers and browser controller run. The test code creates ephemeral keys. No payment or configuration is sent to an external service.

The historical mode is for a separate, verified RC7 copy prepared by the qualification archive's baseline.py. Do not invoke individual test modules against an existing emulator. Previous project-wide release and COST notes are historical material. This guide covers only the payment runner. The original credentials, non-payment CI jobs and election volume tests are outside this procedure.
