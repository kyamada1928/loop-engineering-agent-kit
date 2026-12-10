# ADR-0005: Fleet Architecture

## Status

Accepted

## Context

The M-1 through M-18 self-hosted Codex orchestration roadmap established a secure single-repository production coding pipeline. L 横展開 needs a Fleet layer so existing projects and future projects can become agent-kit managed targets without weakening those boundaries.

## Decision

Fleet root is fixed to:

```text
/Users/example/workplaces
```

Fleet manages eligible Git/GitHub repositories, not arbitrary folders. Repository identity is GitHub `owner/repo`, derived from a GitHub origin URL.

Fleet repository states are:

- `DISCOVERED`: seen by read-only discovery, not trusted for coding.
- `ONBOARDING`: explicitly moving through onboarding.
- `ACTIVE`: trusted and eligible for coding scanner coverage.
- `BLOCKED`: known but not currently eligible due to a required human or configuration action.
- `DISABLED`: explicitly excluded.

Discovery alone does not establish trust. Only `ACTIVE` repositories are coding scanner targets. L-1 discovery is read-only and does not mutate a registry, discovered repository files, GitHub labels, GitHub Issues, GitHub PRs, existing repo maps, allowlists, LaunchAgents, OpenClaw config, runtime config, BookShelf, or `main`.

`koki-agent-kit` itself is not a managed Fleet target. Managed worktrees are not discovered as repositories. Discovery must reject symlink-mediated root escape by skipping symlink root entries and verifying real paths remain under the Fleet root. Nested repositories are reported as ineligible instead of adopted implicitly.

Arbitrary folder adoption is prohibited. A repository must be a Git repository with a GitHub origin and a GitHub `owner/repo` identity before it can be considered eligible for later onboarding.

The Fleet layer does not weaken the M-1 through M-18 security boundaries. OpenClaw continues to use the dedicated bridge and existing allowlist controls; Fleet must not introduce arbitrary shell execution or path-based trust expansion.

Fleet is loosely coupled to idea-foundry. Future handoff metadata may include `source_system` or `request_type`, but those fields must not be used to alter agent-kit security policy, repository trust, scanner eligibility, or execution boundaries.

## Consequences

L-1 can safely enumerate candidate repositories and print a safe summary. L-2 or later must add explicit registry mutation and onboarding rules before any discovered repository becomes `ACTIVE`.

L-2 adds a trusted local Fleet Registry state model, stored outside repositories at `~/.config/koki-agent-kit/fleet-registry.json` by default. The registry uses owner-only parent directory and file permissions, deterministic JSON serialization, and temp-file plus atomic rename persistence. Corrupted JSON, unsupported schema versions, unknown fields, duplicate repo keys, duplicate GitHub identities, duplicate canonical local identities, malformed owner/repo values, invalid states, and invalid transitions safe-stop.

L-2 does not activate repositories. `registerDiscoveredRepository()` records new entries as `DISCOVERED` only. `ACTIVE` remains reachable only through explicit transition validation for later L-3 onboarding flows; no generic CLI is provided to trust arbitrary paths or activate repositories.

The Fleet Registry is not an immediate replacement for the existing trusted repo map or allowlist. For now:

- Fleet Registry: Fleet management state.
- Existing trusted repo map / allowlist: current coding authorization.

L-3 or later must define any integration between these boundaries. BookShelf's current production flow remains unchanged.

L-3 defines repository onboarding as an explicit readiness pipeline:

```text
DISCOVERED
→ ONBOARDING
→ repository inspection
→ required configuration checks
→ baseline verification
→ ACTIVE or BLOCKED
```

Activation requires every readiness check to pass: identity and path drift checks, canonical checkout, supported project type, valid `AGENTS.md`, valid `.agent-kit.yml` with trusted `verificationCommands`, required lifecycle labels, doctor PASS, baseline verification PASS, required isolated parity PASS, not `DISABLED`, and no security blocker. Failures transition only to `BLOCKED` with a machine-readable reasonCode; raw command output, secrets, Issue bodies, and prompts are not stored.

L-3 still does not mutate consumer repositories or GitHub labels. Missing configuration produces an onboarding plan and `BLOCKED`/actions-required output; config generation or onboarding PRs are later scope.

L-4 performs existing repository bulk onboarding for the current eligible Fleet Discovery set. It may update the actual local Fleet Registry and may create missing GitHub lifecycle labels from a fixed trusted label set. It must remain idempotent and repo-isolated. Dirty consumer repositories are not reset, cleaned, stashed, or force-cleaned; they are recorded as `BLOCKED` with `DIRTY_CANONICAL_CHECKOUT`.

After L-4, actual Fleet state is:

- `kyamada1928/BookShelf`: `ACTIVE`
- `kyamada1928/MapAlbum`: `BLOCKED`

Production scanner behavior remains unchanged until L-5.

L-5 replaces the BookShelf-only periodic scanner with a single Fleet scanner LaunchAgent:

- LaunchAgent label: `com.koki.agent-kit.fleet-scanner`
- interval: 300 seconds
- operational model: Fleet Registry → `ACTIVE` repositories → eligible Issue discovery → one selected candidate → existing M-10 through M-18 dispatch path

The Fleet scanner does not reimplement Issue lifecycle, claims, bridge execution, write pipeline, cancellation, recovery, or Telegram behavior. It delegates dispatch to the existing scanner path for the selected repository.

Authorization remains a two-gate policy:

- Fleet Registry state must be `ACTIVE`.
- Existing trusted repo map / `AGENT_KIT_ALLOWED_REPOS` authorization must also pass.

`DISCOVERED`, `ONBOARDING`, `BLOCKED`, and `DISABLED` repositories are not scanned. A repository-specific GitHub read failure is isolated to that repository for the current cycle. Fleet-wide trust failures such as corrupted registry or authorization boundary failure safe-stop or skip dispatch without weakening existing M boundaries.

When multiple ACTIVE repositories have eligible candidates, the Fleet scanner dispatches at most one Issue per cycle to preserve global Codex concurrency of 1. Candidate selection is deterministic: oldest eligible Issue `created_at` first, then stable GitHub `owner/repo`, then Issue number. The existing claim path already includes repository owner/name plus Issue number, so duplicate Issue numbers across repositories do not collide.

L-6 adds automatic future repository onboarding as a prelude to each Fleet Scanner cycle. It does not add another LaunchAgent. The prelude reuses Fleet Discovery, registers only new eligible GitHub identities as `DISCOVERED`, runs Repository Onboarding, and then synchronizes the existing authorization boundary from `ACTIVE` Fleet entries only.

Source-of-truth split after L-6:

- Fleet Registry: Fleet lifecycle state and canonical repository identity.
- Existing repo map / Fleet scanner allowlist: derived coding authorization inputs for `ACTIVE` Fleet entries.

`ACTIVE` state alone still does not authorize coding; the L-5 two-gate policy remains required. `BLOCKED`, `DISABLED`, `DISCOVERED`, and `ONBOARDING` entries must never be added to the derived repo map or allowlist. Authorization sync is atomic, duplicate-safe, no-op when unchanged, and safe-stops on path drift or corrupted Registry state.

Already `ACTIVE` repositories are not re-onboarded every scanner cycle. `BLOCKED` repositories with stable blockers such as dirty canonical checkout are not heavy-retried every cycle. Interrupted `ONBOARDING` state can be resumed only by re-running readiness checks.

L-7 defines the idea-foundry handoff as GitHub-only. idea-foundry may create Issues with `agent:ready` and optional traceability metadata, but agent-kit does not add a dedicated idea-foundry API, daemon, webhook, Codex/OpenClaw invocation path, Registry mutation path, allowlist mutation path, or worktree creation path.

`source_system`, `request_type`, `work_item_id`, `product_id`, `source_run`, and `implementation_phase` are traceability-only. They must not alter repository routing, authorization, execution policy, verification policy, claim identity, branch naming, commit policy, Quality Gate, or merge policy. The Issue is always scoped to the GitHub repository where it exists.

Existing-project handoff requires the repository to already be Fleet `ACTIVE` and authorized. New-project handoff relies on L-6 discovery/onboarding to make a new eligible repository `ACTIVE` before Issue scanning. Inactive repositories remain unscanned even with `agent:ready`.

L-8 requires at least two actual Fleet `ACTIVE` repositories for live multi-repo E2E PASS. The Fleet scanner and M pipeline continue to isolate work by repository identity plus Issue number, preserving separate claim paths, worktree paths, notification correlation, dispatch state, and terminal recovery even when two repositories have the same Issue number.

If the actual Fleet has only one safe `ACTIVE` repository, L-8 must remain `BLOCKED` with `NO_SECOND_SAFE_ACTIVE_REPOSITORY`. A dirty `BLOCKED` repository must not be reset, cleaned, stashed, or otherwise rewritten to satisfy acceptance. Synthetic validation can prove multi-repo isolation and recovery behavior, but it does not replace the two-ACTIVE live acceptance criterion.
