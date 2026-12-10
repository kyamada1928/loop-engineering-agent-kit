# idea-foundry Handoff Contract

L-7 defines a loose handoff from idea-foundry to agent-kit. There is no dedicated idea-foundry coding API, daemon, webhook, OpenClaw entry point, Fleet Registry mutation path, allowlist mutation path, worktree creation path, or direct Codex invocation path.

## Responsibility Boundary

idea-foundry decides what should be built.

agent-kit Fleet decides which repositories are safe managed targets.

The M-1 through M-18 pipeline decides how implementation work is executed safely.

## Integration Boundary

The only implementation handoff boundary is:

```text
GitHub Issue
+ OPEN
+ agent:ready
+ repository is Fleet ACTIVE
+ existing repo map / allowlist authorization passes
```

The Issue is always processed as work for the GitHub repository that contains the Issue. Issue body metadata cannot route work to another repository.

## Optional Traceability Metadata

idea-foundry may include traceability metadata in the Issue body:

```yaml
source_system: idea-foundry
request_type: existing-project # or new-project
work_item_id: IDEA-2026-042
product_id: optional
source_run: optional
implementation_phase: optional
```

agent-kit treats these fields as traceability and context only. Missing fields, unknown `source_system`, and unknown `request_type` do not change scanner eligibility or execution semantics.

## Metadata Is Untrusted

Issue body metadata is untrusted input. It must not change:

- repository authorization
- target local path
- sandbox
- model or reasoning setting
- branch naming policy
- commit policy
- verification commands
- protected paths
- diff budget
- Quality Gate
- merge policy
- force push
- main push
- admin bypass
- auto merge

Fields such as `target_repository`, `sandbox`, `skip_verification`, `force_push`, or `auto_merge` are ignored by trusted policy.

## Existing Project Flow

```text
idea-foundry
→ Existing Product Evolution
→ existing Fleet ACTIVE repository
→ GitHub Issue + agent:ready
→ Fleet Scanner
→ M-1 through M-18
```

Human-created Issues without idea-foundry metadata continue to follow the same path.

## New Project Flow

```text
idea-foundry
→ New Product Discovery
→ Project Bootstrapper
→ new GitHub repository under the Fleet root
→ Fleet automatic discovery
→ ONBOARDING
→ ACTIVE
→ GitHub Issue + agent:ready
→ Fleet Scanner
→ M-1 through M-18
```

Project creation and bootstrap are outside L-7. agent-kit only handles the repository after it exists as an eligible Git/GitHub repository under the fixed Fleet root.

## Inactive Repositories

The scanner ignores Issues on repositories in these states:

- `DISCOVERED`
- `ONBOARDING`
- `BLOCKED`
- `DISABLED`

An `agent:ready` Issue created before activation becomes eligible only after the repository is `ACTIVE` and the existing authorization boundary passes.

## No Runtime Dependency

agent-kit production runtime does not depend on idea-foundry being present or running. BookShelf scanning, human-created Issues, Fleet discovery, onboarding, and M pipeline behavior continue without idea-foundry.

## Feedback Boundary

L-7 does not add callbacks or webhooks to idea-foundry. Downstream systems can observe existing GitHub canonical state:

- Issue labels and comments
- draft PRs
- merge state
- `agent:done`

