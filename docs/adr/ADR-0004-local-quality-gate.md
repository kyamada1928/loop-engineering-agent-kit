# ADR-0004: Mac Mini Local Quality Gate

## Status

Accepted. M-12 implemented.

## Context

M-11 can produce a fixed local commit, normally push it, and open a draft PR after human write approval. Before a human starts review, agent-kit needs a local, repeatable decision that answers: "Is this Codex-created change ready for human PR review?"

GitHub-hosted Actions are not the required gate for normal PRs, and self-hosted GitHub Actions are not adopted. The Mac mini local execution environment remains the authoritative gate.

## Decision

Add `scripts/quality-gate.mjs` as the M-12 local Quality Gate. Its CLI accepts only:

```bash
node scripts/quality-gate.mjs --repo-key <slug> [--commit <sha>] [--json]
```

The repository is resolved from the trusted repo map. The CLI rejects positional arguments, duplicate options, arbitrary paths, arbitrary commands, and arbitrary verification selection.

The gate evaluates:

1. repository identity
2. expected commit, when supplied
3. clean worktree
4. upstream sync
5. trusted configuration
6. `agent-kit doctor`
7. trusted `verificationCommands`
8. project-specific build/test as declared by trusted config
9. isolated parity when configured
10. safe PASS / WARN / FAIL result

## Semantics

`PASS`: human review may start.

`WARN`: no safety failure, but the reviewer should notice warnings such as missing iOS test evidence, optional doctor warnings, optional dependency probes, optional parity failure, or GitHub-hosted Actions not being run.

`FAIL`: fix before review. Examples: doctor failure, verification/build/test failure, repository drift, wrong SHA, unexpected dirty state, invalid verification config, missing required executable, or required isolated parity mismatch.

The gate preserves only safe evidence:

```text
schemaVersion, timestamp, repoKey, result, expectedCommitSha, actualCommitSha,
doctorResult, verificationResult, verificationCommandCount, warningCount,
failureCount, isolatedParityResult, durationMs
```

It does not persist raw stdout/stderr, absolute paths, tokens, environment values, Issue body, Codex output, or allowlist contents.

## Pipeline Integration

The write pipeline order is:

```text
workspace-write
→ verification/repair
→ commit
→ local quality gate
→ normal push
→ draft PR
```

This is safer than gating after PR creation because a local FAIL prevents push/PR side effects. If a future path runs the gate after PR creation, it must not auto-close PRs or delete remote branches. Auto merge remains forbidden.

## iOS / Xcode

Quality Gate never hard-codes BookShelf commands. iOS/Xcode build and test execution comes only from `.agent-kit.yml` `verificationCommands`. If test evidence does not exist, the gate may WARN through doctor, but it must not synthesize `xcodebuild test`.

Repositories can request isolated verification parity with:

```yaml
qualityGate:
  isolatedParity: required
```

`optional` converts parity failure to WARN; `required` makes parity mismatch a FAIL. Missing `qualityGate` preserves backward compatibility.

## Consequences

Normal PR gate: Mac mini local Quality Gate and this repo's `npm run verify`.

GitHub-hosted Actions: manual / optional only.

Self-hosted GitHub Actions: not introduced.
