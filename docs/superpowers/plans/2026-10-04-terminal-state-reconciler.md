# Terminal State Reconciler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a fail-closed, dry-run-by-default reconciler for pending dispatch and notification interaction artifacts whose GitHub and local write-claim evidence proves terminal completion.

**Architecture:** Reuse the Product Loop identity resolver from M1-A3, read GitHub evidence through injected adapters, and share terminal predicates across dispatch and interaction state handling. Apply mode will atomically rewrite only eligible local artifacts and emit an audit receipt; this task will validate production state with dry-run only.

**Tech Stack:** Node.js ESM, Commander-compatible CLI conventions, Vitest, existing JSON state schemas.

## Global Constraints

- Mac-only; do not touch Windows, Research Room, or `fx_trend_project`.
- Do not mutate GitHub lifecycle, runtime configuration, managed worktrees, or production state during this task.
- Default CLI mode is dry-run; mutation requires explicit `--apply`.
- Unknown identities, incomplete evidence, live ownership, and temporal ambiguity fail closed.
- Historical identity and artifact content remain preserved.

---

### Task 1: Establish existing compatibility base and state contracts

**Files:**
- Create: `docs/superpowers/plans/2026-10-04-terminal-state-reconciler.md`
- Modify: none outside isolated worktree history

- [ ] **Step 1:** Merge `origin/feat/product-loop-identity-compat` into the isolated feature branch and verify the resolver is present.
- [ ] **Step 2:** Inspect dispatch, interaction, claim, and GitHub adapter schemas before implementation.
- [ ] **Step 3:** Record the exact terminal states and fields used by current readers.

### Task 2: Add shared terminal evidence evaluation

**Files:**
- Create: `scripts/terminal-state-reconciler/reconciler.mjs`
- Test: `tests/terminal-state-reconciler.test.ts`

**Interfaces:**
- `classifyTerminalState(input)` returns `SAFE_TO_RECONCILE`, `ACTIVE`, `AMBIGUOUS`, `INSUFFICIENT_EVIDENCE`, or `ALREADY_RECONCILED` plus evidence and artifact candidates.
- Input adapters provide GitHub issue/PR data, write claim, ownership status, dispatch artifacts, and interaction artifacts.

- [ ] **Step 1:** Write failing fixture tests for Issue 4 exact SHA matching, identity aliases, and every fail-closed condition.
- [ ] **Step 2:** Run the focused test and confirm the missing reconciler API failure.
- [ ] **Step 3:** Implement deterministic evidence comparison, temporal checks, and no-side-effect dry-run classification.
- [ ] **Step 4:** Run focused tests and confirm all classification cases pass.

### Task 3: Add atomic apply and audit receipt support

**Files:**
- Modify: `scripts/terminal-state-reconciler/reconciler.mjs`
- Modify: `scripts/telegram-response/state.mjs`
- Modify: `scripts/dispatch-consumer/consumer.mjs`
- Test: `tests/terminal-state-reconciler.test.ts`

- [ ] **Step 1:** Add failing tests for dispatch and interaction `reconciled` terminal states, content preservation, hashes, receipts, and idempotent second runs.
- [ ] **Step 2:** Implement schema-compatible terminal predicates and atomic JSON writes behind explicit apply mode.
- [ ] **Step 3:** Implement receipt creation with before/after hashes and exact GitHub/write-claim evidence.
- [ ] **Step 4:** Run focused tests and existing dispatch/notification tests.

### Task 4: Add CLI and batch dry-run scan

**Files:**
- Create: `scripts/terminal-state-reconciler.mjs`
- Modify: `package.json`
- Test: `tests/terminal-state-reconciler.test.ts`

- [ ] **Step 1:** Write CLI tests for single issue, `--all`, legacy identity, canonical identity, default dry-run, and explicit apply requirement.
- [ ] **Step 2:** Implement CLI adapters using existing `gh` conventions; never issue GitHub mutation commands.
- [ ] **Step 3:** Run CLI tests and a fixture-backed batch dry-run.

### Task 5: Full verification and review

**Files:**
- No additional files unless verification exposes a defect.

- [ ] **Step 1:** Run focused reconciler, dispatch, notification, claim, identity tests.
- [ ] **Step 2:** Run typecheck, lint, build, full test suite, and `git diff --check`.
- [ ] **Step 3:** Run Product namespace dry-run only; do not pass `--apply`.
- [ ] **Step 4:** Review the diff and request code review before any commit or PR operation.
