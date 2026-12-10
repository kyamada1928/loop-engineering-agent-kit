# M1-B Host Preflight and Legacy Dispatch Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use inline execution with test-first checkpoints. The user explicitly requested end-to-end execution; do not pause for a workflow choice.

**Goal:** Add authenticated, short-lived Mac host evidence and safely reconcile only legacy Product dispatch artifacts whose serialized state is missing but whose exact downstream lifecycle is terminal.

**Architecture:** Keep host observation in a dedicated Node CLI that emits an HMAC-attested, permission-restricted receipt; verification checks host identity, schema, signature, required gates, and a five-minute freshness limit. Centralize dispatch state normalization and use the same effective-state function in the runtime consumer and terminal reconciler; reconciliation remains dry-run by default and requires exact GitHub, write-claim, ownership, timestamp, and lifecycle evidence before apply.

**Tech Stack:** Node.js ESM, built-in `node:test`/crypto/fs/child_process, Vitest, `gh`, `git`, macOS `dscacheutil`, `curl`, `launchctl`, and OpenClaw CLI.

## Global Constraints

- Do not touch Windows, Research Room, or `fx_trend_project`.
- Do not rename the Product repository, change its remote, cut over Fleet/OpenClaw identity, migrate state, rewrite claims, or change allowlists.
- Preserve the running Product supervisor and its PAUSED continuous-loop state.
- Stop/restart OpenClaw only around actual Development runtime checkout alignment; restore only the baseline-running gateway.
- No production dispatch mutation until merged-main fresh dry-run proves exact Issue #4 artifacts SAFE.
- Never print or persist credentials; host receipts contain only status, metadata, command identity/exit status, and cryptographic attestation.
- Never use destructive Git commands or direct-push to main.

## File Map

- Create `scripts/host-preflight/m1b-host-preflight.mjs`: host probes, signed receipt generation/verification, freshness gate, CLI.
- Create `tests/host-preflight.test.ts`: host/sandbox separation, failed gate, stale/wrong-host/incomplete receipt cases.
- Create `scripts/dispatch-consumer/state.mjs`: canonical dispatch effective-state normalization and terminal-state delegation.
- Modify `scripts/dispatch-consumer/consumer.mjs`: use the shared normalization helper.
- Modify `scripts/terminal-state-reconciler.mjs`: discover legacy state-missing dispatches using the shared effective state.
- Modify `scripts/terminal-state-reconciler/reconciler.mjs`: preserve serialized-missing metadata and require exact terminal evidence for such dispatches.
- Modify `tests/terminal-state-reconciler.test.ts` and `tests/dispatch-consumer.test.ts`: fail-closed legacy state-missing classification, preservation, idempotency, and non-replay.
- Modify `package.json` only if an explicit host-preflight CLI command is needed; avoid adding dependencies.

## Task 1: Host Receipt Contract

- [ ] Add tests proving host PASS remains PASS when sandbox observation is unavailable, and host DNS failure blocks.
- [ ] Add tests rejecting stale receipts, wrong host, missing required fields, and invalid signatures.
- [ ] Run only the host-preflight test file and verify expected failures before implementation.
- [ ] Implement probes with bounded timeouts and record command names/status codes only; never capture token-bearing output into the receipt.
- [ ] HMAC-sign canonical receipt bytes using a per-user key created with exclusive creation and mode `0600`; receipt and containing directory use `0600`/`0700`.
- [ ] Verify receipts only for the exact current hostname, valid signature, required PASS fields, and age ≤ 300 seconds.
- [ ] Run focused tests and inspect output for accidental secret disclosure.

## Task 2: Development Runtime Alignment

- [ ] Reconfirm host DNS/API/auth/Git gates and fresh `origin/main` commit `959bb8a02eafe95815ec864ee3ed71192abe36c8` or descendant.
- [ ] Confirm active runtime checkout is clean and current HEAD is an ancestor of fetched main.
- [ ] Capture gateway baseline, Product supervisor baseline, and Product PAUSED state.
- [ ] Stop the baseline-running OpenClaw gateway with its supported LaunchAgent/CLI mechanism; confirm listener absent.
- [ ] Fast-forward the clean checkout only; verify required PR #114–#119 features and run focused plus `npm run verify` checks.
- [ ] Restart only the baseline-running gateway; verify single PID and authenticated RPC.

## Task 3: Shared Legacy Dispatch State Semantics

- [ ] Add a failing consumer test showing a state-missing schema-v1 artifact has effective state `pending` and reconciled is terminal/non-consumable.
- [ ] Run the focused test and verify failure is specifically the missing normalization behavior.
- [ ] Implement a shared helper that distinguishes serialized `MISSING` from effective `pending`, validates schema-v1, and recognizes canonical terminal states.
- [ ] Update consumer normalization to use the helper without changing legacy consumer behavior.
- [ ] Add failing reconciler tests for safe legacy-state-missing artifacts and negative cases: unmerged/absent PR, repository/Issue/PR/head/merge mismatch, nonterminal claim, ownership/recovery, missing/newer timestamps, pending interaction, and newer lifecycle.
- [ ] Run those tests and verify expected failures before changing the reconciler.
- [ ] Extend discovery to find absent-state files only in exact Product namespace and valid issue directory; keep explicit unknown states fail-closed.
- [ ] Reconciliation must write `state: reconciled`, terminal reason/evidence, preserve all old content and timestamps, and include `serialized_state_before: MISSING` plus `effective_state_before: pending` in the receipt.
- [ ] Add freshness/hash checks and verify reconciled artifacts are ignored by all existing consumer paths.
- [ ] Run focused tests and relevant full suite.

## Task 4: Review, Verify, PR, and Merge

- [ ] Run focused host, dispatch-consumer, terminal-reconciler, ownership, identity, and OpenClaw bridge tests.
- [ ] Run `npm run verify` from the isolated worktree and `git diff --check`.
- [ ] Review the complete diff for fail-open behavior, secret leakage, incorrect scope, and destructive state handling; obtain independent code review.
- [ ] Commit only after all required verification passes; push feature branch and create PR (never push main directly).
- [ ] Confirm exact PR head, base, required checks, mergeability, and zero Critical/Important findings; merge only after gates pass.

## Task 5: Production Dry-Run and Issue #4 Apply

- [ ] Use the exact merged-main revision in a clean isolated worktree.
- [ ] Obtain fresh authenticated GitHub evidence for Issue #4 and PR #6; unreadable or mismatched evidence blocks apply.
- [ ] Run dry-run using both `idea-foundry` and `loop-engineering-product`; require identical exact artifact set/classification.
- [ ] Apply only the two explicitly SAFE missing-state artifacts one at a time, after rechecking artifact hashes, ownership, and evidence.
- [ ] Verify receipts, preserved historical fields, state=`reconciled`, consumer non-replay, no claim/GitHub/worktree mutation, and canonical/legacy scan equivalence.
- [ ] Confirm the pending Product decision is unchanged and unconsumed.

## Task 6: Final M1-B Readiness and Cutover

- [ ] Generate a fresh signed host receipt, verify repository identity/target absence/admin and runtime readiness, and rescan all Product blockers.
- [ ] Record baseline runtime states and freeze the pending decision; stop only baseline-running components and verify quiescence.
- [ ] Regenerate/verify host receipt immediately before GitHub rename; abort if any required gate changed.
- [ ] Rename the GitHub Product repository, verify stable repository ID and preserved metadata, then update only Product `origin` and active logical identity mappings required by M1-B.
- [ ] Preserve the legacy local path, state root, namespace, historical records, worktrees, LaunchAgent labels, and allowlist.
- [ ] Resume OpenClaw first; require authenticated RPC and canonical+legacy lookup; then resume Product supervisor only if it was running before, keeping continuous loop PAUSED.
- [ ] Final scan must show no pending dispatch/interaction, active recovery/write/ownership, replay risk, or legacy lookup failure; verify pending decision hashes and runtime stability.

## Verification Commands

- Focused: `npm test -- tests/host-preflight.test.ts tests/terminal-state-reconciler.test.ts tests/dispatch-consumer.test.ts`
- Full required gate: `npm run verify`
- Whitespace: `git diff --check`
- Host receipt: `node scripts/host-preflight/m1b-host-preflight.mjs --output <private-receipt-path>` then `node scripts/host-preflight/m1b-host-preflight.mjs --verify <receipt-path>`
- Dry-run only before the separately gated production apply; never infer terminal state from old cached GitHub data.
