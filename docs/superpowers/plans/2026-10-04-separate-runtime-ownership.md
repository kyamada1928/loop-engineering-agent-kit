# Separate Runtime Ownership from Workflow State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `pr-open` workflow state independent from runtime ownership and add a fail-closed, read-only rename-safety assessment.

**Architecture:** Keep workflow lifecycle and claim consistency in the existing terminal reconciler. Change ownership resolution to use only explicit Issue-bound runtime evidence, then add a pure assessment helper combining GitHub terminality, ownership, pending-artifact absence, replay analysis, and legacy lookup. No production-state or GitHub mutation is introduced.

**Tech Stack:** Node.js ESM, Vitest, existing `koki-agent-kit` state/identity helpers.

## Global Constraints

- Mac-only scope; do not touch Windows, Research Room, or `fx_trend_project`.
- Use an isolated worktree and feature branch; never edit the canonical dirty checkout.
- Do not mutate production durable state, GitHub, runtime processes, claims, write-claims, worktrees, or branches.
- `pr-open` is workflow evidence only and must not imply runtime ownership.
- Unknown or unreadable required evidence fails closed.

### Task 1: Define the semantic contract with failing tests

**Files:**
- Modify: `tests/runtime-ownership.test.ts`
- Create: `tests/rename-safety.test.ts`

**Interfaces:**
- `resolveRuntimeOwnership(input)` returns `ACTIVE_OWNERSHIP`, `NO_ACTIVE_OWNERSHIP`, or `OWNERSHIP_UNKNOWN`.
- `assessRepositoryRenameSafety(input)` returns workflow, ownership, claim-consistency, replay, legacy-lookup, and rename-safety fields.

- [ ] Add tests proving a `pr-open` write claim with no explicit owner returns `NO_ACTIVE_OWNERSHIP`.
- [ ] Add tests proving an Issue-bound lock, recovery, worker, or lease returns `ACTIVE_OWNERSHIP`.
- [ ] Add tests for Product terminal PR + consumed dispatch + no interaction + no replay + legacy lookup, expecting `NON_BLOCKING_LEGACY_STATE` even with ambiguous claim SHA.
- [ ] Add negative tests for pending artifacts, replay-capable state, non-terminal PR, unknown ownership, and failed legacy lookup.
- [ ] Run focused tests and verify they fail for the missing semantic behavior.

### Task 2: Implement ownership separation and rename-safety assessment

**Files:**
- Modify: `scripts/terminal-state-reconciler/ownership.mjs`
- Create: `scripts/rename-safety/assessment.mjs`
- Modify: `scripts/terminal-state-reconciler/reconciler.mjs` only if shared predicates are required.

**Interfaces:**
- `resolveRuntimeOwnership` ignores workflow state alone and evaluates explicit ownership evidence.
- `assessRepositoryRenameSafety({ issue, pullRequest, workflow, claimConsistency, ownership, artifacts, replay, legacyLookup })` is pure and fail-closed.

- [ ] Remove workflow claim states from `activeReasons`.
- [ ] Preserve explicit active evidence reason codes: bound process, lock, recovery, lease, heartbeat, or owner token.
- [ ] Add deterministic assessment reason codes and require all rename-safety criteria before returning `NON_BLOCKING_LEGACY_STATE`.
- [ ] Keep SHA mismatch as claim consistency only; never normalize or rewrite it.

### Task 3: Add fixture-based coverage and integration compatibility

**Files:**
- Modify: `tests/terminal-state-reconciler.test.ts`
- Modify: `tests/product-loop-identity.test.ts` only if the assessment needs a shared lookup assertion.

- [ ] Add fixtures for Issues 9/19/52/62/70/74 and 17/21 without reading machine-local state.
- [ ] Verify canonical and legacy Product identities produce the same legacy lookup result.
- [ ] Verify terminal reconciler behavior remains fail-closed and unchanged for actual pending artifacts.
- [ ] Run focused ownership, rename-safety, terminal reconciler, identity, dispatch, and recovery tests.

### Task 4: Verify the repository and prepare review

**Files:**
- No additional production files.

- [ ] Run `npm run verify`, typecheck, lint, build, smoke, and `git diff --check` using repository scripts.
- [ ] Confirm no production state, GitHub, runtime, claim, write-claim, or worktree mutation occurred.
- [ ] Review the diff against this plan and request code review before any merge or push.
