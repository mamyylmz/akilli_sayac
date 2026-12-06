# AGY QA FIX HANDOFF — FINAL RELAY AUTHORITY REPAIR

## Candidate Information

- **Source Failed Candidate SHA:** `2284ae8921c255c9a7269c8e29bfb91be4c20f47`
- **Fix Branch:** `fix/relay-authority-model-input-final`
- **Latest Codex Decision Addressed:** `FAIL_FIX_REQUIRED`
- **Scope:** Technical resolution of CQA-001 blockers (Node emulator production signing removal, real `.slx` model input injection via `Akilli_Sayac/Kesme_Testi`, and pre-creation acknowledgement temporal validation) plus documentation cleanup, while strictly preserving CQA-002 through CQA-006.

---

## 1. Fix A — Node Emulator Production Signing Authority Elimination

- **Finding ID:** CQA-001 (Part 1 - Node Signing Authority)
- **Problem Statement:** With `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` configured, the standalone Node consumer (`scripts/simulink-relay-consumer.mjs`) previously accepted `hmacKeyHex` and generated an accepted HMAC signature, transitioning commands to `applied` without MATLAB/Simulink execution.
- **Root Cause:** `scripts/simulink-relay-consumer.mjs` implemented an HMAC-SHA256 signer (`signRelayAck`) and accepted `hmacKey` / `hmacKeyHex` parameters.
- **Resolution:**
  - Completely removed HMAC signing capability from `scripts/simulink-relay-consumer.mjs`.
  - Removed `createHmac` import and `signRelayAck` helper.
  - Removed `hmacKey` and `hmacKeyHex` options from `runRelayConsumer`.
  - The standalone Node emulator strictly ignores `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` even when present in `process.env`.
  - Output envelope always contains `signatureBase64: ""` and `algorithm: "NON_AUTHORITATIVE_EMULATOR"`.
  - Hard separation: Production authority is reserved for MATLAB/Simulink consumer only. Test authority is handled exclusively via dedicated test signer (`writeAuthoritativeResponse`) in test code with explicit test dependency injection.
- **Files Modified:**
  - `scripts/simulink-relay-consumer.mjs`
  - `docs/SIMULINK_RELAY_PROTOCOL.md`
  - `docs/INTEGRATION.md`
- **Regressions Added:**
  - `N1`: Standalone Node emulator launched as a child process with `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` in environment outputs `signatureBase64: ""` and cannot transition commands to `applied` (remains `pending`).
  - `N2`: Direct Node emulator execution with passed `hmacKeyHex` produces non-authoritative output and remains `pending`.
  - `N3`: Dedicated test signer injection transitions `pending -> applied`.

---

## 2. Fix B — Drive Real Simulink Model Input (`Akilli_Sayac/Kesme_Testi`) and Observe Signal

- **Finding ID:** CQA-001 (Part 2 - Model Input Path & Signal Observation)
- **Problem Statement:** `simulink/role_komut_tuketici.m` assigned to a base workspace variable `assignin('base', 'Role_Komut', ...)` which was not connected to the saved model. Inspection of `simulink/Akilli_Sayac.slx` XML showed that Goto `Role_Komut` (SID 52) was wired directly from the `Kesme_Testi` Step block (SID 51), which feeds From `Role_Komut` (SID 195) into `Koruma_Mantigi` input 1 (Mux input 5).
- **Resolution:**
  - Removed `assignin('base', 'Role_Komut', ...)`.
  - Injected command directly into the actual connected block path: `Akilli_Sayac/Kesme_Testi`.
  - Step block parameters `Time`, `Before`, and `After` are parameterized with `komutStr` ('1' for energized, '0' for deenergized) using `Simulink.SimulationInput` (`setBlockParameter`) or runtime `set_param` override.
  - Enabled port-level data logging on `Koruma_Mantigi` outports: Port 1 (`role`) and Port 5 (`red_maske`), with `SignalLogging` set to `on`.
  - Implemented real signal observation from `logsout`:
    - Reads `role` signal (`getElement('role')` / `find('role')` / `get('role')`).
    - Reads `red` signal for protection mask evaluation.
    - Decides `applied` vs `rejected` strictly based on observed model output, not requested input.
  - If requested is `energized` but protection keeps relay `deenergized` (`modelGozlemRole == 0`), generates `rejected` with `OVERLOAD_ACTIVE` / protection reason, never false `applied energized`.
  - Guaranteed model cleanup: Restores original block parameters (`Time`, `Before`, `After`), restores port logging settings, resets `Dirty` to `off`, and deletes autosave files so `.slx` is NEVER permanently modified or left dirty.
  - Fails closed: If model execution or signal observation fails, emits unauthenticated rejection (`signatureBase64: ""`, `code: "MODEL_EXECUTION_UNAVAILABLE"`), never signing a fabricated success.
- **Files Modified:**
  - `simulink/role_komut_tuketici.m`
- **Regressions Added:**
  - `N7`: Static verification confirming that `role_komut_tuketici.m` drives `Akilli_Sayac/Kesme_Testi` block parameters, configures `Koruma_Mantigi` port logging, does not use disconnected `assignin('base', 'Role_Komut')`, and XML inspection confirms the signal path from `Kesme_Testi` (SID 51) to `Goto6` (SID 52) to `From22` (SID 195) to `Koruma_Mantigi` (SID 202).
  - `N8`: Protection result mismatch produces safe `rejected` (`deenergized`) and never false `applied energized`.

---

## 3. Fix C — Acknowledgement Temporal Validation (`acknowledgedAt >= createdAt`)

- **Finding ID:** CQA-001 (Part 3 - Temporal Validation Gap)
- **Problem Statement:** A validly signed acknowledgement with `acknowledgedAt` dated before stored command `created_at` transitioned to `applied`.
- **Root Cause:** `FileRelaySimulatorAdapter.syncCommand` compared `acknowledgedAt` against `expiresAt`, but did not compare it against `existing.created_at`.
- **Resolution:**
  - Added strict temporal validation matrix in `FileRelaySimulatorAdapter.syncCommand`:
    - `command.createdAt <= acknowledgement.acknowledgedAt <= command.expiresAt`
    - `backendSyncTime < command.expiresAt`
  - Validates parsed timestamps with `Number.isFinite(...)` to reject invalid or NaN timestamps.
  - Enforces `ack.expiresAt === existing.expires_at`.
  - Acknowledgements with `acknowledgedAt < createdAt` are strictly rejected and command remains `pending`.
  - Boundary case: `acknowledgedAt === createdAt` is accepted if all other checks pass.
  - Boundary case: `syncTime >= expiresAt` is strictly rejected even if acknowledgement was signed before expiry.
- **Files Modified:**
  - `apps/api/src/simulator-adapter.ts`
  - `docs/SIMULINK_RELAY_PROTOCOL.md`
- **Regressions Added:**
  - `N4`: Signed acknowledgement predating command creation (`acknowledgedAt < createdAt`) is rejected and remains `pending`.
  - `N5`: Signed acknowledgement at exact creation boundary (`acknowledgedAt === createdAt`) is accepted (`applied`).
  - `N6`: Deterministic verification of expiry boundaries (`syncTime >= expiresAt` rejected; `acknowledgedAt === expiresAt` with `syncTime < expiresAt` accepted).

---

## 4. Documentation Cleanup

- **Stale Counts Fixed:**
  - `docs/TEST_RESULTS.md`: Updated summary from stale 43 tests to exact 69 tests (7 files, 69 passed). Detailed breakdown updated for all 7 files, Section 9 A–G, R1–R15, and N1–N8.
  - `docs/AGY_CANDIDATE_HANDOFF.md`: Updated from 43 to 69 software tests (`protocol/software tests`).
  - `docs/DEVELOPMENT_STATUS.md`: Updated test count to 69 tests.
  - `docs/INTEGRATION.md`: Clarified that Node emulator is strictly non-authoritative protocol/software test tooling and cannot sign.
- **Required Terminology Distinctions Applied:**
  - Software relay tests: `protocol/software tests`
  - MATLAB consumer: `authoritative model-side implementation`
  - Runtime state: `candidate MATLAB/Simulink execution not yet independently run`
  - Historical evidence: `historical MATLAB R2026b 195/195`

---

## 5. Preservation of CQA-002 Through CQA-006

- **CQA-002 (Synthetic Provenance):** PRESERVED. Full-day synthetic compatibility data is cleanly marked `sentetik_uyumluluk_verisi: true`, stored in SQLite, returned via API, and rendered dynamically in HAN UI.
- **CQA-003 (Strict Types & Clean Builds):** PRESERVED. `tsc -b`, `tsc -p apps/api/tsconfig.json`, `tsc -p apps/web/tsconfig.json`, Vite web build, and API build pass with zero errors.
- **CQA-004 (Lifecycle & Conflict Handling):** PRESERVED. Pending commands remain non-terminal; conflicting in-flight commands return 409; duplicate commands and replayed responses are idempotent.
- **CQA-005 (Historical MATLAB Suite Counts):** PRESERVED. Historical count (A–C 93, D 39, B 23, E 26, F 7, G 7 = 195) is documented strictly as `historical MATLAB R2026b 195/195` evidence.
- **CQA-006 (Git Ancestry):** PRESERVED. Branch `fix/relay-authority-model-input-final` is branched directly from candidate `2284ae8921c255c9a7269c8e29bfb91be4c20f47`.

---

## 6. Full Verification Results

| Check                           | Command                                                   | Status                                                                                             |
| ------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Project references typecheck    | `./node_modules/.bin/tsc -b`                              | PASS                                                                                               |
| API typecheck                   | `./node_modules/.bin/tsc -p apps/api/tsconfig.json`       | PASS                                                                                               |
| Web typecheck                   | `./node_modules/.bin/tsc -p apps/web/tsconfig.json`       | PASS                                                                                               |
| Linter                          | `./node_modules/.bin/eslint . --max-warnings 0`           | PASS (0 warnings, 0 errors)                                                                        |
| Formatter                       | `node ./node_modules/prettier/bin/prettier.cjs --check .` | PASS                                                                                               |
| Unit & Integration Tests        | `./node_modules/.bin/vitest run`                          | PASS (7/7 files, 69/69 tests)                                                                      |
| Web Production Build            | `./node_modules/.bin/vite build apps/web`                 | PASS                                                                                               |
| API TCP Smoke Test              | `node --test apps/api/dist/smoke.tcp.js`                  | PASS (1/1 passed)                                                                                  |
| Git Whitespace & Conflict Check | `git diff --check`                                        | PASS (clean)                                                                                       |
| Frozen Lockfile Validation      | `pnpm install --frozen-lockfile`                          | NOT_AVAILABLE (offline sandbox / Corepack requires network; node_modules intact)                   |
| Dependency Audit                | `pnpm audit --audit-level high`                           | NOT_AVAILABLE (offline sandbox / Corepack requires network; previously verified 0 vulnerabilities) |
| Secret Scanner                  | `gitleaks`                                                | NOT_AVAILABLE (not installed)                                                                      |

---

## 7. MATLAB/Simulink Runtime Status

- **Environment Status:** MATLAB / Simulink / Octave are NOT installed on this host.
- **Execution Declaration:** `Candidate MATLAB/Simulink runtime validation NOT EXECUTED.`
- **Historical Evidence:** `historical MATLAB R2026b 195/195` (A–C 93, D 39, B 23, E 26, F 7, G 7) from earlier development branches is preserved strictly as historical evidence.
