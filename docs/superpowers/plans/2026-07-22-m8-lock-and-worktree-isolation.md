# M-8 Lock and Worktree Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a read-only `issue-readonly-isolated` runner with global Codex locking and per-Issue detached git worktrees.

**Architecture:** Keep `scripts/codex-run.mjs` as the CLI entry and move reusable runner responsibilities into focused ESM modules under `scripts/codex-runner/`. Preserve `exec-readonly` and `issue-readonly` behavior while adding isolated orchestration, structured logs, and cleanup preservation rules.

**Tech Stack:** Node.js ESM, `execFileSync`/`spawnSync`, Vitest CLI integration tests, GitHub CLI and Git mocked in tests.

## Global Constraints

M-8 remains read-only only; do not implement workspace-write, branch creation, commit, push, PR automation, OpenClaw, webhooks, notifications, auto-merge, or parallel task execution.

---

### Task 1: Modularize Existing Runner

**Files:**
- Modify: `scripts/codex-run.mjs`
- Create: `scripts/codex-runner/cli.mjs`
- Create: `scripts/codex-runner/preflight.mjs`
- Create: `scripts/codex-runner/issue.mjs`
- Create: `scripts/codex-runner/logging.mjs`

- [x] Move existing parsing, preflight, issue, prompt, logging, and spawn behavior into modules.
- [x] Keep `exec-readonly` and `issue-readonly` outputs and exit-code behavior compatible.
- [x] Run existing codex runner tests and verify regressions before adding M-8 behavior.

### Task 2: Add Atomic Global Lock

**Files:**
- Create: `scripts/codex-runner/lock.mjs`
- Modify: `tests/codex-runner.test.ts`

- [x] Write tests for atomic acquisition, conflict, metadata, release ownership, stale recovery policy, and signal-testable release API.
- [x] Implement lock directory creation with `fs.mkdirSync` atomicity under `os.tmpdir()/koki-agent-kit/locks/codex-global.lock`.
- [x] Record only safe metadata and refuse automatic unknown lock deletion.

### Task 3: Add Worktree Root and Worktree Lifecycle

**Files:**
- Create: `scripts/codex-runner/worktree.mjs`
- Modify: `tests/codex-runner.test.ts`

- [x] Write tests for `AGENT_KIT_WORKTREE_ROOT` validation, path generation, detached add, validation, safe remove, dirty preservation, remove failure preservation, and run ownership.
- [x] Implement absolute root validation, realpath normalization, repository containment rejection, safe creation, and symlink replacement rejection.
- [x] Implement detached worktree add from `origin/<default branch>`, validation, and non-force cleanup.

### Task 4: Add Isolated Orchestration

**Files:**
- Modify: `scripts/codex-runner/cli.mjs`
- Modify: `tests/codex-runner.test.ts`

- [x] Write tests for dry-run no lock/no worktree/no Codex, lock conflict no Codex, worktree failure no Codex, Codex cwd being the worktree, and exit-code propagation.
- [x] Implement `issue-readonly-isolated`, `--dry-run`, and `--recover-stale-lock`.
- [x] Extend structured logs with M-8 fields while excluding secrets, environment values, prompts, and Issue body.

### Task 5: Documentation, Verification, Commit, Push, PR

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/SECURITY.md`
- Modify: `docs/WBS.md`
- Modify: `IMPLEMENTATION_SUMMARY.md`

- [x] Document isolated runner usage, worktree root, stale lock policy, cleanup preservation, and remaining non-goals.
- [x] Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:smoke`, and `git diff --check`.
- [ ] Commit, normal push, and create an unmerged Pull Request.
