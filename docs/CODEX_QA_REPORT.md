# CODEX QA REPORT — RELEASE GATE RETEST

## CODEX QA HANDOFF

### Candidate

- SHA: 2284ae8921c255c9a7269c8e29bfb91be4c20f47
- WORKTREE: /home/muhammed/projects/akilli_sayac, branch fix/codex-final-relay-provenance; clean at start, this QA report changed by review. Previous SHA 6bb28987a6ae2c69ef5580ab873f813f6614da77 is an ancestor.
- ENVIRONMENT: Linux, Node v26.13.1 (project requests Node 24), pnpm 12.21.0. MATLAB/Simulink, Octave and gitleaks unavailable. The requested Prompts/codex_promt.md does not exist; the present Prompts/codex_prompt.md was read completely and followed.

### Previous Finding Status

- CQA-001: NOT RESOLVED — BLOCKER. A standalone Node emulator still produces an accepted HMAC-signed applied response when given the production key. The MATLAB script's workspace assignment does not drive the saved model's Role_Komut signal.
- CQA-002: RESOLVED. Synthetic metadata source flows through import, SQLite, dashboard API and HAN source rendering.
- CQA-003: RESOLVED. Typechecks, API/web production builds and TCP smoke pass.
- CQA-004: RESOLVED. Pending is nonterminal; conflicting in-flight command returns 409; duplicates/replays are idempotent in exercised tests.
- CQA-005: RESOLVED as historical inventory only: A–C 93, D 39, Battery 23, E 26, F 7, G 7, total 195. No candidate MATLAB execution.
- CQA-006: RESOLVED. All three required source refs are ancestors of HEAD; each ancestry command returned exit 0.

### Relay Authority Verification

- NODE_PRODUCTION_SIGNING: FAIL. Independent /tmp/relay-qa-repro.mjs configured FileRelaySimulatorAdapter from AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX, then invoked the actual exported runRelayConsumer with hmacKeyHex from that same process environment. syncCommand returned true and status applied. The script at scripts/simulink-relay-consumer.mjs:45-64 and :298 still implements HMAC signing. Its ordinary keyless invocation, the internal TypeScript Node consumer, and autoProcess remained pending; no accidental child-process forwarding was found. The explicit signing option remains a reproducible bypass of the required never-authoritative Node boundary.
- ACTOR_BINDING: PASS. Validly signed wrong actorId remained pending in independent reproduction and committed R12.
- EXPIRY_BINDING: PASS. Validly signed wrong expiresAt remained pending in independent reproduction and committed R13.
- SYNC_TIME_EXPIRY: PASS for stored expiry at or before sync time; deterministic R14 and independent expired-command reproduction remained pending. HIGH temporal gap: a validly signed acknowledgedAt before stored created_at still transitioned to applied.
- HMAC: PASS for standard SHA-256, deterministic canonical JSON, 32-byte hex key parsing, constant-time comparison, and missing/wrong/malformed signature rejection. Missing configured key fails closed. HMAC does not establish MATLAB origin while the Node script can sign with the key.
- REPLAY: PASS. R10 consumes an acknowledgement once; the second sync returns false without another applied audit.
- MATLAB_AUTHORITY_STATIC_REVIEW: FAIL. role_komut_tuketici.m loads and simulates Akilli_Sayac.slx and attempts to read logsout role, but only assignin('base','Role_Komut',...) represents the requested command. Inspection of the saved .slx XML shows Role_Komut Goto SID 52 is wired directly from Kesme_Testi Step SID 51 (system_root.xml lines 1907-1908); the Step uses t_kesme and values 1/0. The workspace variable is not the Step input or parameter, so the requested command is not actually applied to the model. Logging of role/red was not verified at runtime. The test helper signs a constructed envelope and does not prove model execution.
- MATLAB_RUNTIME: SIMULINK_RUNTIME = NOT_EXECUTED_ENVIRONMENT_LIMITATION.

### Verification Summary

- SOFTWARE: PASS for executed gates. tsc -b, API and web tsc -p, eslint, prettier, Vitest (7 files/61 tests), Vite web build, pnpm API build, TCP smoke (1/1), frozen-lockfile install, dependency audit (no known vulnerabilities), and git diff --check exited 0. Node 26 raised an engine warning. No .skip/.only/xit/xtest/skipIf/runIf found. Changed tests add negative assertions; their successful applied/rejected cases use a signing helper, not actual MATLAB.
- CONTRACT_1_0: PASS for synthetic compatibility. node scripts/generate-simulink-export.mjs produced 1440 rows, 12 events and deterministic SHA-256 values. Full-day API import returned 201; duplicate returned 409. Committed tests cover checksum mismatch, wrong meter, path traversal and symlink rejection.
- DATABASE: PASS in exercised scope. A QA file-backed SQLite import and active-run selection succeeded. Deliberate duplicate measured_at at row 1440 caused UNIQUE failure and full transaction rollback (0 run rows, 0 measurement rows). PRAGMA foreign_key_check returned []; PRAGMA integrity_check returned ok.
- AGGREGATION: PASS. API returned 1440, 96 and 24 buckets for 1, 15 and 60 minutes.
- BILLING: PASS. Full-day bill API returned 200 and 50,180,100 microlira; billing tests include prior microlira precision regression.
- HAN: PASS for data path and web build. Generated metadata says sentetik_uyumluluk_verisi=true. SQLite and dashboard API returned the same synthetic source and trusted_source=0; App.tsx displays stored currentRun.source. The SQLite is_fixture flag is 0 because the schema reserves it for short excerpt fixtures, not full-day synthetic imports. No browser visual run was made.
- SECURITY: FAIL on relay authority. Reviewed authentication, role/relay/tariff authorization, replay/idempotency, rate limit, CORS, localhost bind, body limit, path traversal, symlink defense, parameterized SQL, sanitized API errors, and audit logs. No committed real HMAC key or production fallback was found; .env.example contains placeholders. GITLEAKS = NOT_EXECUTED_ENVIRONMENT_LIMITATION.
- DOCUMENTATION: PARTIAL. Integration documentation distinguishes synthetic Node output from MATLAB output, and current TEST_RESULTS text marks 195 as historical. docs/TEST_RESULTS.md still lists 43 tests in its summary despite 61 executed. docs/AGY_CANDIDATE_HANDOFF.md also lists 43. The relay protocol and test prose imply model-authoritative results where tests only write synthetic signed envelopes. These are documentation-only inaccuracies, separate from the runtime blocker.

### Findings

- BLOCKER: CQA-001 Node signing boundary. With AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX set, runRelayConsumer({ exchangeDir, hmacKeyHex: process.env.AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX }) writes a valid signed applied response. The production-configured FileRelaySimulatorAdapter accepts it and mutates the command/relay state without MATLAB. Independent reproduction: sync=true, status=applied. The same script without a key and the internal autoProcess consumer returned pending.
- BLOCKER: Intended MATLAB authority path does not apply the command to the saved model. The script assigns a base-workspace Role_Komut variable, but saved model XML connects Kesme_Testi Step SID 51 directly to Role_Komut Goto SID 52. A matching observed relay result could therefore be signed without the requested value having driven the model. Actual runtime behavior awaits MATLAB-capable review, but the wiring mismatch is statically reproducible.
- HIGH: An acknowledgement with a valid HMAC and acknowledgedAt earlier than stored command created_at is accepted as applied. Independent reproduction returned sync=true/status=applied; syncCommand only compares acknowledgedAt to expiry.
- MEDIUM: None.
- LOW: Stale 43-test summary in docs/TEST_RESULTS.md and docs/AGY_CANDIDATE_HANDOFF.md; protocol/test wording overstates actual MATLAB execution.

### Release Decision

FAIL_FIX_REQUIRED

### Independent Review Requirements

Not applicable while reproducible blockers remain. A later MATLAB-capable independent review must run the candidate .slx aggregate suite and observe command input, protection result, relay output and signed acknowledgement together.

### Required AGY Fixes

1. Remove authoritative signing from scripts/simulink-relay-consumer.mjs, including explicit hmacKey/hmacKeyHex options, so Node emulator output cannot satisfy the production verifier.
2. Wire the requested command into the actual Akilli_Sayac.slx Role_Komut input before simulation and sign only a verified observed result; ensure the intended role/red logging exists in the saved model.
3. Reject acknowledgements earlier than the stored command creation time and add a regression for the reproduced transition.
