# R4 — Stale terminal interaction reconciliation

## Goal

Add a generic, fail-closed, read-only-by-default evaluator for pending Product interactions. It must assess interaction terminality independently from write-claim consistency and must never fabricate a human response.

## Plan

1. Add fixture-driven tests for supported interaction types, exact lifecycle binding, ownership/recovery/dispatch guards, timestamp ordering, unsupported input, claim inconsistency, and preservation/audit behavior in temporary state only.
2. Implement a pure interaction terminality classifier with explicit `SAFE_TO_RECONCILE`, `ACTIVE`, `AMBIGUOUS`, `INSUFFICIENT_EVIDENCE`, and `ALREADY_RECONCILED` results.
3. Implement a generic read-only-by-default interaction scan CLI that resolves Product legacy/canonical identities and emits per-interaction evidence without mutating production state.
4. Add a temporary-fixture apply helper only for future R4.1 use and tests; do not invoke it against machine state.
5. Verify callback consumers treat `reconciled` as terminal, run focused and full checks, self-review, and create/merge the feature PR if all gates pass.
6. Run the merged-main production dry-run for both legacy and canonical aliases; never pass `--apply`.

## Safety gates

- Do not edit the canonical checkout.
- Do not rewrite claims, write-claims, GitHub lifecycle, worktrees, or pending decisions.
- Do not stop/restart runtime.
- Production invocation is dry-run only.
- Unknown interaction types, missing evidence, active ownership, and replay-capable conditions fail closed.
