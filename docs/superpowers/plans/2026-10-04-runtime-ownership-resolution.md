# Runtime Ownership Resolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use inline execution with TDD and verification checkpoints.

**Goal:** Make Issue-specific runtime ownership deterministic without converting missing or unreadable evidence into a safe result.

**Architecture:** Add a small pure ownership resolver that distinguishes active, inactive, and unknown evidence. Keep global supervisor liveness separate from Issue-bound process ownership, and adapt the terminal reconciler to consume the explicit status while preserving legacy boolean test inputs.

**Tech Stack:** Node.js ESM, Vitest, existing terminal-state reconciler.

## Global Constraints

- Mac-only; do not touch Windows, Research Room, or `fx_trend_project`.
- Do not apply production reconciliation, mutate GitHub, claims, write-claims, worktrees, or runtime configuration.
- Fail closed: unreadable, contradictory, or unsupported ownership evidence remains `OWNERSHIP_UNKNOWN`.
- Historical/terminal artifacts are not runtime ownership.

### Task 1: Define the ownership contract with failing tests

**Files:**
- Create: `scripts/terminal-state-reconciler/ownership.mjs`
- Test: `tests/runtime-ownership.test.ts`

- [ ] Add tests for active claim, active recovery, valid bound process, no active ownership, unreadable evidence, and reconciler self-process exclusion.
- [ ] Run the focused tests and confirm they fail because the resolver is not implemented.

### Task 2: Implement the pure resolver

**Files:**
- Modify: `scripts/terminal-state-reconciler/ownership.mjs`

- [ ] Return `ACTIVE_OWNERSHIP`, `NO_ACTIVE_OWNERSHIP`, or `OWNERSHIP_UNKNOWN` with machine-readable reason codes.
- [ ] Require Issue/repository binding for process evidence.
- [ ] Treat unknown evidence as unknown rather than inactive.

### Task 3: Integrate process and lock observation

**Files:**
- Modify: `scripts/terminal-state-reconciler.mjs`
- Modify: `scripts/terminal-state-reconciler/reconciler.mjs`
- Test: `tests/terminal-state-reconciler.test.ts`

- [ ] Exclude the reconciler command itself from process ownership matching.
- [ ] Convert observed ownership into the explicit resolver status.
- [ ] Ensure only `ACTIVE_OWNERSHIP` blocks reconciliation; `OWNERSHIP_UNKNOWN` remains fail-closed.
- [ ] Add regression coverage for a running global supervisor with no Issue binding.

### Task 4: Verify and review

- [ ] Run focused ownership and reconciler tests.
- [ ] Run `npm run verify`, typecheck, lint, build, smoke, and `git diff --check`.
- [ ] Run merged-main production dry-run only; do not use `--apply`.
- [ ] Self-review for false `NO_ACTIVE_OWNERSHIP`, self-process matching, and identity mismatch.
