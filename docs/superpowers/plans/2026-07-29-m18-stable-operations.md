# M-18 Stable Operations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Inline execution in this session. Subagents are disabled by the user request.

**Goal:** Add human-reviewed Telegram merge, terminal `agent:done`, safe stale-state convergence, and operations documentation.

**Architecture:** Reuse existing Telegram opaque callback state. Store PR merge metadata server-side, pin the reviewed head SHA, re-fetch GitHub state at callback time, and update Issue/claim only after GitHub confirms `MERGED`.

**Tech Stack:** Node.js ESM scripts, GitHub CLI, Vitest, JSON state root.

## Global Constraints

- No auto merge, force push, rebase, `reset --hard`, `git clean`, admin bypass, or forced worktree removal.
- BookShelf PR #20 is merged only by human Telegram button tap.
- Targeted tests first; `npm run verify` once at the end.

---

### Task 1: Terminal State

- [x] Add `agent:done` to the mutually exclusive agent state set.
- [x] Add write claim terminal state `merged` with PR number, merged commit SHA, mergedAt, reviewed head SHA, merge method, and cleanup status.
- [x] Keep historical claims parseable and avoid backfill.

### Task 2: Telegram Human Merge

- [x] Extend PR ready cards with `PRを確認` and `レビュー済み・マージ`.
- [x] Store merge metadata server-side behind an opaque one-time token.
- [x] Re-fetch Issue, claim, PR, SHA, checks, cancellation, and mergeability before merge.
- [x] Confirm PR `MERGED` before converging Issue to `agent:done` and claim to `merged`.

### Task 3: Operations Docs And Verification

- [x] Document human review, no auto merge, SHA pinning, branch protection respect, Issue remains open, minimal notifications, and `tools.exec.mode=ask`.
- [ ] Run targeted tests, `npm run verify`, runtime install, live BookShelf PR #20 card, and restart smoke.
