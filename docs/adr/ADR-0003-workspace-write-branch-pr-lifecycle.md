# ADR-0003: Workspace-Write · Branch · Commit · Draft PR Lifecycle

## Status

Accepted. M-11a design complete; **M-11b implemented** (`scripts/write-runner/`, `scripts/agent-state-validator.mjs`); **M-11c implemented** (`scripts/commit-runner/`); **M-11d implemented** (`scripts/publish-runner/`).

`Accepted` means the design decisions are adopted as the implementation contract for M-11b onward. Branch creation and commit exist only in M-11c, and remote publish / draft PR creation exists only in M-11d, each behind its own kill switch. LaunchAgent changes remain unimplemented. M-11c success deliberately leaves the Issue at `agent:implementing`; M-11d moves it to `agent:pr-open` only after the draft PR is verified.

## Context

M-10 is production-ready for read-only analysis:

```text
agent:ready
  → periodic scanner (M-10f LaunchAgent)
  → local read-only claim
  → agent:running
  → dedicated bridge
  → Codex read-only (sandbox=read-only)
  → agent:analyzed | agent:blocked | agent:failed
```

Canonical read-only queue design remains `docs/adr/ADR-0002-github-issue-queue-state-machine.md`.

M-11 extends the pipeline so that **only Issues a human explicitly re-approves after read-only analysis** may proceed to file changes, a fixed Issue branch, commit, push, and a **draft** pull request. Automatic merge remains forbidden. Human merge remains mandatory.

This ADR defines lifecycle, claims, gates, and failure policy. Implementation starts at M-11b.

## Decision

### Separation of read-only and write

- `agent:ready` remains **read-only analysis only**.
- Attaching `agent:ready` must never trigger workspace-write, branch creation, commit, push, or PR creation.
- Write proceeds only after a successful read-only terminal state and a **human-only** approval label transition.

Recommended write lifecycle:

```text
agent:analyzed
  → agent:write-approved   (human only)
  → agent:implementing     (system)
  → agent:pr-open          (system)
```

Safe stops:

```text
agent:write-approved → agent:blocked
agent:implementing   → agent:blocked
agent:implementing   → agent:failed
```

### Unified agent state labels (mutually exclusive)

```text
agent:ready
agent:running
agent:analyzed
agent:write-approved
agent:implementing
agent:pr-open
agent:blocked
agent:failed
```

Exactly one agent state label may be present. Multiple agent state labels = **invalid**.

Invalid state policy (unchanged from M-10 spirit, expanded set):

```text
do not process
do not auto-repair
do not auto-remove labels
do not start bridge / Codex
```

**M-11b prerequisite — unified agent-state validator (implemented in M-11b as `scripts/agent-state-validator.mjs`):**

```text
- Shared agent-state validator must cover all 8 labels above
- All agent state labels remain mutually exclusive
- Issues with multiple agent state labels are not processed
- No automatic label repair
- M-10 read-only scanner must use the same unified validator
- Do not add write labels (write-approved / implementing / pr-open)
  to any real repository until the shared validator is in place
```

The validator is the single source of the eight labels for both the M-10 read-only scanner and the M-11b write runner. It exports two separate repository-label requirement sets so adopting the write labels stays a deliberate, per-repository act:

```text
M10_REQUIRED_REPO_LABELS   ready / running / analyzed / blocked / failed
  → checked by the M-10 scanner (assertAgentLabelsConfigured)

M11_WRITE_REQUIRED_REPO_LABELS   write-approved / implementing / blocked / failed
  → checked by the M-11b write runner only
```

An M-10 scan therefore keeps working on repositories that have no write labels yet, while a write run stops with `write-label-configuration-incomplete` until a human creates them. Any `agent:*` label outside the eight is an unknown label: it makes the state invalid rather than being ignored, and `replaceAgentStatePreservingOtherLabels` refuses to rewrite such an Issue.

### Human-only approval transition

```text
agent:analyzed → agent:write-approved
```

- **Subject:** human only
- System must **never** auto-attach `agent:write-approved`
- Successful read-only analysis alone must **never** auto-advance to write
- Human removes `agent:analyzed` and adds `agent:write-approved` as the approval act

### M-11 phase split

| Phase | Scope | Status after M-11a |
| --- | --- | --- |
| M-11a | Write approval · branch · PR lifecycle design (this ADR) | DONE |
| M-11b | Isolated workspace-write on a **detached** worktree: Codex file changes + diff/protected/budget inspection + preserve. **No branch / commit / push / PR**. Requires unified 8-state validator first. | DONE |
| M-11c | Re-validate preserved M-11b worktree/claim → create fixed branch → run verification → commit. **No push / PR**. | DONE |
| M-11d | Push · draft PR creation (no auto-merge) | DONE |
| M-11e | BookShelf-limited live PoC | DONE |

Overall M-11 is **DONE**. M-11e-2a completed the isolated verification parity contract after a pre-Issue BookShelf live PoC stop, and M-11e-2b completed the BookShelf Issue #15 live write pipeline through draft PR #16 with one human write approval.

M-11e-2b follow-up makes approval context durable: new write claims store `approvalContextDigest`, computed from repository owner/name, Issue number, Issue body digest, and base commit SHA. Historical claims without this field remain schema-compatible but cannot be automatically resumed; resume must reject missing or mismatched digest and require fresh human approval.

#### Verification parity contract

Before a write lifecycle starts, readiness may require verification parity:

```text
same repository commit
+ same trusted verificationCommands
+ supported isolated worktree
→ same functional verification result
```

`scripts/pipeline-readiness.mjs --isolated-parity` runs canonical baseline verification first, then creates a detached probe worktree at the same origin/default commit and runs the same structured `verificationCommands`. It reports only safe metadata: command id, argv match, termination kind, exit code, signal, error code, timeout flag, elapsed time, output truncation flag, retained output byte count, and cleanup result. It does not persist raw stdout/stderr, local absolute paths, environment values, Issue body, or tokens. Clean probes are removed with normal `git worktree remove`; dirty probes are preserved; force cleanup is not used.

#### M-11b responsibilities (exclusive)

```text
- create a detached worktree from origin/<default-branch>
- record baseCommitSha
- run Codex workspace-write in that worktree
- inspect diff / protected paths / diff budget
- compute changeSetDigest and diff summary counts
- do not create a branch
- do not commit
- do not push or create a PR
- preserve a dirty detached worktree when changes are valid
- keep Issue at agent:implementing only
- keep write claim in implemented with handoff metadata
```

#### M-11c responsibilities (exclusive)

```text
- pass handoff validation (HEAD, digest, diff summary, branch/PR absence, …)
- create the fixed branch agent/issue-<n>-implementation only after validation
- run project verification commands (when configured)
- create one commit with the fixed message
- do not push
- do not create a PR
```

M-11b must **not** check out or create `agent/issue-<n>-implementation`. Branch creation is **M-11c only** (`scripts/commit-runner/`), and only after handoff validation.

### Kill switches (one per milestone)

Each write milestone has its own switch, so enabling workspace-write never implies enabling commit:

```text
M-11b   AGENT_KIT_ENABLE_WORKSPACE_WRITE must be exactly "1"
M-11c   AGENT_KIT_ENABLE_LOCAL_COMMIT    must be exactly "1"
```

Any other value — unset, empty, `0`, `true`, `yes`, `1 ` — refuses the run:

```text
M-11b   exit code 3 (EX_CONFIG), reasonCode workspace-write-disabled
M-11c   exit code 3 (EX_CONFIG), reasonCode local-commit-disabled

no global lock
no write claim create or update
no worktree
no Codex process
no branch
no verification command
no commit
no Issue label mutation
```

`--dry-run` is exempt in both runners: it performs read-only validation only and never needs a kill switch. A switch is compared, never logged, and no environment value appears in the result JSON or on stderr.

Neither runner takes any other input. The only CLI options are `--repo-key`, `--issue`, and `--dry-run`; there is deliberately no way to pass a prompt, model, sandbox, approval policy, branch, commit message, verification command, or shell command.

### Write eligibility

Process only when **all** hold:

```text
OPEN Issue (normal Issue, not a PR)
exactly agent:write-approved (no other agent state labels)
read-only claim exists with state=analyzed
write claim does not exist
repository is allowlisted
repository is on default branch, clean, origin-synced (ahead=0, behind=0)
target branch does not already exist (local or remote)
no open PR already references this Issue as the agent implementation head
```

Do **not** process: CLOSED Issues, PRs, invalid label states, existing write claims, dirty/ahead/behind repositories, existing target branches, or existing open agent-implementation PRs.

### Write claim (separate from read-only claim)

Do **not** overwrite M-10 read-only claims under:

```text
claims/<owner>--<repo>/issue-<number>/claim.json
```

Use a separate persistent tree under `AGENT_KIT_STATE_ROOT`:

```text
write-claims/
└── <owner>--<repo>/
    └── issue-<number>/
        └── claim.json
```

Initial M-11: at most **one** write claim per Issue.

Conceptual write-claim states:

```text
approved
implementing
implemented
committed
pushed
pr-open
blocked
failed
```

`implemented` means Codex workspace-write and diff/protected/budget inspection have completed successfully, but the fixed branch and commit have **not** been created yet (M-11b terminal success before M-11c). It is the implemented-pending-commit holding state.

M-11b implemented the first five states (`approved`, `implementing`, `implemented`, `blocked`, `failed`) with an explicit transition table. **M-11c adds `committed`** and **M-11d adds `pushed` / `pr-open`**, so the implemented table is now:

```text
approved     → implementing | blocked | failed
implementing → implemented  | blocked | failed
implemented  → committed    | blocked | failed
committed    → pushed       | failed
pushed       → pr-open      | failed
pr-open      → (terminal)
blocked      → (terminal)
failed       → (terminal)
```

`implemented` is the M-11b → M-11c handoff edge; `committed` is the M-11c → M-11d handoff edge. `pr-open`, `blocked`, and `failed` are terminal, so a run can never resurrect a stopped claim. Each transition uses compare-and-set on `runId` and expected state.

Allowed metadata fields (minimum):

```text
schemaVersion
runId
pid
createdAt
updatedAt
repositoryOwner
repositoryName
issueNumber
state
branchName
commitSha
pullRequestNumber
reasonCode
baseCommitSha
codexExitCode
changeSetDigest
changedFileCount
addedLines
deletedLines
```

Field admission follows the behaviour, not the long-term schema: a milestone that never creates a branch, commit, or PR must never be able to record one. M-11b rejected `branchName`, `commitSha`, and `pullRequestNumber`. **M-11c admits `branchName` and `commitSha`**. **M-11d admits `pullRequestNumber` only when state=`pr-open`**. These fields are constrained rather than free-form:

```text
branchName   when state=committed, must equal agent/issue-<n>-implementation
commitSha    when state=committed, must match /^[0-9a-f]{40}$/ or /^[0-9a-f]{64}$/
baseCommitSha  same 40- or 64-hex rule (SHA-1 and SHA-256 repositories)
```

A claim in `committed` must additionally still carry its handoff evidence (`baseCommitSha`, `codexExitCode === 0`, `changeSetDigest`), so committing cannot erase what was validated. The claim is written with mode `0o600` inside a `0o700` directory; directory creation is the atomic conflict gate, and updates are written to a temporary file and renamed.

Field meanings (handoff integrity):

```text
baseCommitSha:
  commit SHA of origin/<default-branch> used when M-11b created the detached worktree

codexExitCode:
  Codex workspace-write exit code from M-11b; must be 0 when state=implemented

codexTerminationKind:
  safe M-11b diagnostic classification: exit-zero, exit-nonzero,
  spawn-failed, timeout, signal, output-overflow, or invalid-output

codexElapsedMs:
  non-negative elapsed milliseconds for the fixed M-11b Codex child process

codexOutputTruncated:
  boolean indicating stdout/stderr exceeded the fixed retained-output budget;
  this is not a technical failure by itself

codexRetainedOutputBytes:
  non-negative byte count retained by the fixed bounded output budget, capped
  at 64 KiB across stdout and stderr; raw output is never stored

changeSetDigest:
  SHA-256 digest of the change set that passed M-11b diff inspection

changedFileCount:
  inspected changed-file count (tracked + untracked + deleted)

addedLines:
  inspected added-line count

deletedLines:
  inspected deleted-line count
```

Forbidden in write claim / logs:

```text
Issue body / comments
Codex prompt or response full text
repository absolute path
worktree absolute path
token / OAuth / Keychain / env values
```

Worktree location is **never** stored as an absolute path. Derive it deterministically from:

```text
AGENT_KIT_WORKTREE_ROOT
repositoryOwner
repositoryName
issueNumber
runId
```

using the fixed layout under Worktree below.

- No automatic write-claim deletion
- No automatic stale write-claim deletion
- No automatic retry until an explicit human recovery design exists (later milestone)

### Branch naming (created in M-11c only)

Do **not** derive branch names from Issue title or body.

Fixed pattern:

```text
agent/issue-<positive-issue-number>-implementation
```

Example: `agent/issue-42-implementation`

M-11b never creates or checks out this branch. M-11c creates it from the preserved detached worktree after re-validation.

Rules:

```text
must not be the default branch
no existing local branch with that name
no existing remote branch with that name
do not reuse another Issue's branch
force push forbidden
push to an existing remote branch forbidden
```

If the branch already exists → `agent:blocked`. Do not auto-delete or overwrite.

### Worktree

Create write worktrees under existing `AGENT_KIT_WORKTREE_ROOT`, Issue-scoped:

```text
<worktree-root>/
└── <owner>--<repo>/
    └── write/
        └── issue-<number>/
            └── <run-id>/
```

#### M-11b worktree rules

```text
outside the source repository
symlink worktree root rejected
Issue-scoped and run-scoped
created from origin/<default-branch> as a detached HEAD worktree
record baseCommitSha = validated detached HEAD (origin/default SHA)
do not create or check out agent/issue-<n>-implementation
reuse existing M-8 global execution lock (acquired by the M-11 write runner)
Codex concurrency remains 1
on successful diff inspection, preserve the dirty detached worktree
```

#### M-11c worktree / branch rules

```text
derive worktree path from AGENT_KIT_WORKTREE_ROOT + claim fields (no stored absolute path)
pass M-11c handoff validation (below) before any branch creation
create and check out agent/issue-<n>-implementation from that worktree
then run verification and commit
```

- **M-11 write runner** acquires the M-8 global execution lock
- **Scanner must not** acquire the M-8 global execution lock (M-10 ownership unchanged)

### Codex workspace-write fixed launch

```text
codex exec
approval_policy=never
sandbox=workspace-write
```

Requirements:

```text
shell: false
fixed argv array
fixed trusted prompt template
Issue body = untrusted task context only
Issue body must not supply action / model / sandbox / approval / repo / branch / commands
no arbitrary shell commands from CLI
must not write outside the worktree / repository boundary
stdout/stderr must be continuously drained
raw stdout/stderr must not be stored in claims, persistent logs, or safe stdout
retained output budget is a fixed trusted 64 KiB across stdout and stderr
output beyond the retained budget is discarded and must not terminate Codex
timeout remains a fixed trusted 30 minutes and may terminate Codex
```

Issue body may describe *what to implement*. It must not control:

```text
repository, branch, base branch, commit message, PR destination,
model, sandbox, approval policy, protected paths, test commands, environment
```

### Protected paths (two layers)

#### Hard-coded denylist (not overridable)

At minimum:

```text
.git/**
.github/workflows/**
.env
.env.*
**/*.pem
**/*.key
**/*token*
**/*secret*
**/auth.json
AGENTS.md
.agent-kit.yml
```

macOS local config, Codex auth, periodic-scanner runtime config, state root, and worktree root are outside the repository and are never write targets.

#### Project-defined `protectedPaths`

Read `.agent-kit.yml` `protectedPaths` as trusted repository config.

- Issue body / Codex cannot alter protected path policy
- Hard-coded denylist cannot be disabled by `.agent-kit.yml`
- Symlink escapes that write outside the repository are rejected

### Diff inspection (M-11b, before preserve / before any commit)

After Codex exits in M-11b, before marking the write claim `implemented`, require:

```text
there are changes
all changes are inside the repository / worktree
no protected path changes
no symlink-based external references
no submodule / gitlink changes
no oversized binary additions
no secret-like file additions
```

Initial PoC hard limits:

```text
max changed files: 20
max added lines: 1000
max deleted lines: 1000
max single file size: 1 MiB
```

Exceeding limits → `agent:blocked`. Do not auto-accept a subset of changes. Do not create a branch or commit in M-11b.

### changeSetDigest contract

`changeSetDigest` covers the full change set that passed inspection, including **tracked, untracked, and deleted** paths.

Canonicalization policy (implementation + unit tests land in **M-11b**). At minimum, each entry includes, in a fixed canonical order:

```text
relative path
change type
file mode
file size
file content SHA-256, or a deleted marker
```

Requirements:

```text
path is repository-relative
paths are sorted by a fixed rule (e.g. byte order)
absolute paths are not included
mtime is not included
raw diff text is not stored on the write claim
symlinks include the link target in the inspection input
symlinks pointing outside the repository → blocked
submodule / gitlink → blocked
```

#### Exact serialization (fixed by the M-11b implementation)

`scripts/write-runner/digest.mjs` defines the byte layout. M-11c must recompute the digest the same way, so the format is now normative:

```text
one JSON object per change entry, in this exact field order:
  path, changeType, mode, size, contentSha256
serialized with JSON.stringify (no whitespace, no trailing commas)
each object followed by a single LF (0x0a), including the last one
entries sorted by Buffer.compare of the UTF-8 bytes of path (not by code point)
encoded as UTF-8
digest = SHA-256 over the concatenated bytes, lowercase hex
```

Field values:

```text
path            repository-relative POSIX path, no leading "./", no "." or ".." segment
changeType      "added" | "modified" | "deleted"
mode            six-digit octal string: 100644, 100755, 120000
                (deleted entries reuse the mode recorded in the index)
size            byte length of the file content; symlinks use the byte length of
                the link target; deleted entries use 0
contentSha256   lowercase SHA-256 hex of the file content; for a symlink, of the
                link target string; for a deleted entry, the literal "DELETED"
```

Duplicate paths are rejected rather than deduplicated, and `mtime`, owner, inode, and raw diff text are absent by construction. A change set of one added file therefore serializes to exactly one line:

```text
{"path":"src/created.ts","changeType":"added","mode":"100644","size":42,"contentSha256":"<64 hex>"}\n
```

### M-11b success snapshot

On M-11b success:

```text
Issue label:
  keep agent:implementing only
  do not return to agent:analyzed
  do not return to agent:write-approved

write claim:
  state=implemented
  baseCommitSha=<validated base SHA>
  codexExitCode=0
  changeSetDigest=<validated digest>
  changedFileCount=<count>
  addedLines=<count>
  deletedLines=<count>
```

Still no branch, commit, push, or PR in M-11b.

### M-11c handoff validation

Before creating the fixed branch, M-11c must re-validate **all** of the following:

```text
write claim state=implemented
Issue is OPEN normal Issue (not a PR)
Issue agent state label is exactly agent:implementing
read-only claim state=analyzed
worktree path can be derived safely from claim fields + AGENT_KIT_WORKTREE_ROOT
worktree is a regular directory
no symlink escape on the worktree path or its parents
worktree is registered against the target source repository
worktree is detached HEAD
worktree HEAD == baseCommitSha
source repository identity matches the claim
no protected-path violations
within diff budget
changedFileCount / addedLines / deletedLines match the claim
recomputed changeSetDigest matches the claim
fixed local branch does not exist
fixed remote branch does not exist
no open PR already uses the fixed head branch
```

Fixed local branch, remote branch, and open-PR checks run at **M-11b start** and again at **M-11c start**. Do not create the fixed branch until handoff validation passes.

### Preserved worktree drift policy

If, after M-11b success, the preserved worktree content or HEAD has changed (including `changeSetDigest` mismatch):

```text
do not create a branch
do not commit
do not delete the worktree
do not auto-restore prior contents
do not auto-retry
transition Issue to agent:blocked
update write claim to blocked
```

`changeSetDigest` mismatch uses reasonCode `preserved-worktree-drift`.

If only one of Issue label update and claim update succeeds, follow the existing policy: **no automatic rollback**; stop for human review.

### Pre-commit gate (M-11c)

Minimum before commit (after fixed branch exists):

```text
write claim state is implemented
preserved worktree re-validates
Codex exit was 0 (recorded)
worktree is dirty (non-empty diff)
diff is non-empty
no protected-path violations
within diff budget
repository identity matches claim
current branch matches fixed branch name
branch is not the default branch
```

Project-specific build/test hardening is **M-12**. Verification commands are never taken from the Issue body, the Codex output, the CLI, or the environment — the only source is the project's own `.agent-kit.yml`.

#### Structured verification commands (M-11c contract)

The free-form `commands.*` strings in `.agent-kit.yml` (`npm run build`, `xcodebuild … | xcpretty`) are documentation for humans and CI authors. They are shell strings, so running them would reintroduce the arbitrary-shell boundary that M-11b removed. M-11c therefore reads a **separate, optional, structured key** and never executes `commands.*`:

```yaml
verificationCommands:
  - id: build
    argv: ["npm", "run", "build"]
  - id: test
    argv: ["npm", "test"]
```

Contract:

```text
argv is a real argv vector; spawned with shell:false
argv[0] must be an allowlisted basename
  npm npx node yarn pnpm bun swift xcodebuild cargo go python3 python
  or an absolute path resolving inside the worktree
no argument may contain a NUL byte
cwd is always the preserved worktree
env is a minimal overlay: PATH HOME TMPDIR LANG LC_ALL plus GIT_TERMINAL_PROMPT=0
  (no inherited AGENT_KIT_* / GH_TOKEN / GITHUB_TOKEN / OPENAI_API_KEY)
max 8 commands, max 32 argv entries, max 256 characters per entry
per-command timeout 10 min, total verification budget 30 min
stdout/stderr are captured and discarded; only id + exitCode + passed are reported
missing or empty verificationCommands → blocked (verification-command-missing)
first non-zero exit → stop, do not commit → blocked (verification-failed)
```

The key is optional and the config schema stays strict elsewhere, so repositories that predate M-11c still validate; they simply cannot be committed by the runner until they declare how to verify themselves. On verification failure the branch is kept (evidence for the human) and no commit is created.

#### Managed worktree verification environments

Fresh managed worktrees must not depend on untracked local state from the canonical checkout. Python repositories can declare a trusted verification environment:

```yaml
verificationEnvironment:
  python:
    type: venv
    requirements: requirements-dev.txt
```

This is environment preparation, not a free-form setup hook. The runner creates `.venv` inside the managed worktree and installs only the tracked requirements file using fixed argv before running `verificationCommands`. The requirements path must be repository-relative, tracked by Git, non-symlinked, and inside the worktree. Issue body text, Telegram messages, Codex output, and environment variables cannot add package names or setup commands. `.venv` root symlink escapes are rejected; generated symlinks inside `.venv` are allowed as virtualenv internals. Setup failure is `verification-environment-missing` and is classified as an environment/toolchain blocker, not an implementation source repair.

### Commit (M-11c)

Fixed message (not derived from Issue title):

```text
feat: implement issue #<number>
```

Rules:

```text
one commit per Issue in the initial design
empty commit forbidden
amend forbidden
no rewriting of existing commits
do not change signing settings
do not auto-change Git user config
```

If Git identity is unavailable → `agent:blocked` (`git-identity-missing`). Identity is probed read-only with `git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT` under `GIT_TERMINAL_PROMPT=0`, before the branch is created; the runner never writes `user.name` or `user.email`.

Staging is explicit: the runner passes the inspected change-set paths as literal pathspecs (`git add --pathspec-file-nul` semantics via `:(literal)`), never `-A`, `-a`, or `.`. After staging, the staged/unstaged/untracked sets and the recomputed digest must still match the claim, otherwise the run blocks with `preserved-worktree-drift` **before** any commit exists.

After commit, re-verify the commit message is exactly the fixed message, the parent is `baseCommitSha`, HEAD is the new commit on the fixed branch, and the worktree is clean. Write claim → `committed` with `branchName` / `commitSha` / `reasonCode=issue-committed`. The Issue **stays** at `agent:implementing`: a local commit is not a reviewable outcome, so the label only moves again in M-11d when a PR exists.

### Push

Fixed:

```text
git push -u origin agent/issue-<number>-implementation
```

Forbidden:

```text
--force / --force-with-lease
push to default branch
updating an existing remote branch
other remotes / arbitrary refspecs
```

Before push: confirm remote branch does not exist. After push: confirm remote SHA equals local HEAD.

### Pull request

Initial M-11 creates **draft PRs only**.

```text
base: repository default branch
head: agent/issue-<number>-implementation
draft: true
```

Title:

```text
Agent implementation for issue #<number>
```

Body: fixed safe template may include:

```text
Related to #<number>
changed file count
added / deleted line counts
verification command names that ran
verification results (pass/fail summary)
human review required
must not auto-merge
```

Must not include:

```text
full Issue body
full Codex response
local paths
tokens
environment values
raw command output
```

Use `Related to #<number>` — **not** `Closes #<number>` — so merge does not auto-close the Issue.

After PR creation:

```text
agent:implementing → agent:pr-open
write claim → pr-open
```

PR number may be stored on the write claim.

### Cleanup / preserve

| Situation | Policy |
| --- | --- |
| workspace-write failure, dirty worktree | preserve; `blocked` or `failed`; human inspect; no force cleanup |
| after commit, before push failure | keep local branch + worktree; no auto reset / branch delete |
| after push, PR create failure | do not delete remote branch; keep local worktree, branch, write claim |
| after successful draft PR | keep draft PR, remote branch, local branch, and preserved worktree in the initial M-11d implementation |

Local branch deletion and worktree cleanup are deferred to M-11e or M-18.

### Failure classification

#### `blocked` (policy / preflight / human judgment)

```text
workspace-write-disabled
global-execution-lock-conflict
write-approval-missing
invalid-agent-label-state
read-only-analysis-missing
write-claim-conflict
branch-already-exists
open-pr-already-exists
repository-dirty
repository-ahead
repository-behind
repository-diverged
default-branch-mismatch
repository-not-allowlisted
insufficient-repository-permission
state-root-unavailable
issue-not-found-before-run
issue-closed-before-run
issue-became-pull-request
issue-identity-mismatch
issue-state-changed-during-run
protected-path-changed
protected-path-config-invalid
secret-like-file-added
submodule-change-detected
symlink-escape-detected
change-outside-repository
no-changes-produced
diff-budget-exceeded
verification-command-missing
verification-failed
git-identity-missing
worktree-preserved-for-safety
preserved-worktree-missing
preserved-worktree-ownership-mismatch
preserved-worktree-head-mismatch
preserved-worktree-drift
preserved-worktree-invalid-state
```

#### `failed` (unexpected technical failure)

```text
worktree-root-unavailable
worktree-setup-failed
codex-spawn-failed
codex-timeout
codex-output-invalid
codex-output-too-large
codex-exited-nonzero
codex-terminated-by-signal
git-command-failed
commit-failed
push-failed
pr-create-failed
claim-update-failed
github-label-update-failed
write-label-configuration-incomplete
internal-error
```

Neither blocked nor failed auto-retries.

The successful M-11b terminal reason code is `implemented-pending-commit`: file changes passed inspection and are preserved, and the commit is deliberately deferred to M-11c. The successful M-11c terminal reason code is `issue-committed`: the fixed branch and exactly one commit exist locally, and push/PR are deliberately deferred to M-11d.

#### Process exit codes (shared by M-11b and M-11c)

```text
0   implemented / committed, or an eligible --dry-run
2   CLI / argument error
3   configuration error (workspace-write-disabled, local-commit-disabled)
4   repository preflight failure
5   GitHub read failure
6   global execution lock conflict
7   write claim conflict
8   label lifecycle failure (write labels missing, PATCH failed)
9   failed
10  terminal claim update failure (claim and Issue may have diverged)
11  blocked
1   internal error
```

Exactly one JSON line is printed on stdout, restricted to an allowlist of primitive fields. Absolute paths, the Issue body, the prompt, Codex stdout/stderr, changed path lists, and environment values are never printed, never stored on the claim, and never logged.

### State update order (best-effort; not fully atomic)

#### M-11b

```text
resolve repo key → origin → GitHub identity (read-only)
→ fetch Issue (body used only to build the prompt)
→ read-only eligibility evaluation
→ --dry-run exits here
→ kill switch check
→ acquire M-8 global execution lock (action issue-workspace-write)
→ create write claim (approved)
→ re-fetch / re-validate Issue (unified 8-state validator)
→ require write labels to exist on the repository
→ agent:write-approved → agent:implementing
→ write claim → implementing
→ create detached worktree from origin/<default-branch>
→ record baseCommitSha
→ symlink preflight on the whole worktree
→ Codex workspace-write
→ diff / protected / budget inspection
→ compute changeSetDigest + diff summary counts
→ write claim → implemented (with baseCommitSha, codexExitCode=0, digest, counts)
→ keep Issue at agent:implementing only
→ preserve dirty detached worktree
→ release the global execution lock
```

On any safe stop after the `agent:implementing` transition, the runner updates the claim to `blocked`/`failed` **and** moves the Issue label to `agent:blocked`/`agent:failed`, so the label and the claim agree. A clean worktree is removed; a dirty one is always preserved for inspection. If the terminal label update itself fails, the claim keeps the authoritative reason and `issueStateTransition` stays `write-approved-to-implementing`, marking the divergence for a human instead of retrying.

#### M-11c

```text
resolve repo key → origin → GitHub identity (read-only)
→ fetch Issue (metadata only; the body is never read in M-11c)
→ read-only eligibility: claim=implemented, Issue OPEN + agent:implementing,
  read-only claim analyzed, worktree re-validation, branch/PR absence, Git identity
→ --dry-run exits here
→ kill switch check (AGENT_KIT_ENABLE_LOCAL_COMMIT)
→ acquire M-8 global execution lock (action issue-local-commit)
→ re-fetch / re-validate Issue (unified 8-state validator)
→ require write labels to exist on the repository
→ full handoff validation again, under the lock
→ create fixed branch agent/issue-<n>-implementation (git switch -c)
→ re-check branch name, non-default, HEAD == baseCommitSha, digest unchanged
→ project verification commands (verificationCommands)
→ stage inspected paths only → re-check sets + digest
→ commit (fixed message, no amend, no --allow-empty)
→ verify parent == baseCommitSha, message, clean worktree, branch
→ write claim → committed (branchName, commitSha, reasonCode=issue-committed)
→ keep Issue at agent:implementing
→ release the global execution lock
```

M-11c never runs `git push`, `gh pr create`, `git commit --amend`, `git reset --hard`, `git worktree remove`, or `git branch -D`. On a safe stop it moves the claim to `blocked`/`failed` and the Issue to `agent:blocked`/`agent:failed`, and it preserves the worktree **and** any branch it already created; recovery is a human decision.

#### M-11d

```text
resolve repo key → origin → GitHub identity (read-only)
→ fetch Issue (metadata only; body is never read)
→ read-only eligibility: claim=committed, Issue OPEN + agent:implementing,
  read-only claim analyzed, fixed branch/worktree/commit re-validation,
  remote branch absence, open PR absence, WRITE+ permission
→ --dry-run exits here
→ kill switch check (AGENT_KIT_ENABLE_REMOTE_PUBLISH)
→ acquire M-8 global execution lock (action issue-remote-publish)
→ re-fetch / re-validate Issue and claim
→ require write labels to exist on the repository
→ re-check remote branch absence
→ git push -u origin agent/issue-<n>-implementation
→ verify origin branch SHA == claim.commitSha
→ write claim → pushed (reasonCode=issue-pushed)
→ create draft PR with fixed title/body/base/head
→ verify exactly one open draft PR for the fixed branch and head SHA
→ Issue → agent:pr-open
→ write claim → pr-open (PR number only, reasonCode=issue-pr-open)
→ preserve local branch, remote branch, worktree, and draft PR
```

If Issue label update and claim update diverge, **do not auto-rollback**. Record state and stop for human review.

### LaunchAgent / M-10f relationship

- The running M-10f LaunchAgent continues to detect **`agent:ready` only** (read-only).
- M-11a does **not** change LaunchAgent, plist, or periodic installer.
- M-11 write runners start as **manual one-shot CLI**.
- Periodic write detection, write LaunchAgent, and Telegram approval wiring are **out of scope** for M-11a/M-11b; schedule them after M-11e and/or M-15 approval/stop design.

### Explicit non-goals for M-11a

```text
Codex workspace-write runner implementation
GitHub label mutation code
branch / commit / push / PR creation code
LaunchAgent changes
OpenClaw config changes
BookShelf repository changes
auto-merge
automatic retry
stale write-claim deletion
```

## Consequences

- Read-only and write phases share GitHub Issue identity but use **separate claims**, **separate labels**, and **separate human gates**.
- M-10 production path remains undisturbed while M-11 is designed and implemented incrementally.
- Draft-only PRs and `Related to #n` keep human merge and Issue lifecycle under human control.
- Diff budgets and dual protected-path layers reduce accidental secret / workflow / config damage in early write PoCs.
- Incomplete distributed transactions (label vs claim) require human recovery tooling later (M-15 / M-18), not silent repair.

## Open Questions

1. **Local branch deletion after successful draft PR** — deferred to M-11d.
2. **When write becomes periodically scheduled** — after M-11e confidence and alignment with M-15 stop/approval; not M-11b.
3. **Shared 8-state label validator** — resolved in M-11b: `scripts/agent-state-validator.mjs` is shared by the M-10 scanner and the write runner, and only the write runner requires the write labels to exist.
4. **Interaction with Telegram approval (M-13/M-15)** — GitHub label `agent:write-approved` remains the authoritative write gate; Telegram may later *request* human GitHub action but must not bypass it.
5. **Verification command selection for multi-command projects** — resolved in M-11c: the runner executes only the structured `verificationCommands` argv vectors declared in `.agent-kit.yml`, in declaration order, stopping at the first failure. Free-form `commands.*` shell strings are never executed, and richer orchestration stays M-12.
6. **ADR-0002 mutual-exclusion set** — remains the documented read-only subset until M-11b lands the shared validator; this ADR defines the target unified set.

### Resolved in this ADR

**M-11b → M-11c handoff integrity** — adopted:

```text
baseCommitSha on the write claim
changeSetDigest + diff summary counts on the write claim
deterministic worktree path derivation (no absolute path storage)
M-11c handoff re-validation before branch creation
drift → blocked (no auto-repair / no auto-retry)
```

Exact digest canonicalization bytes and their unit tests landed in M-11b; see *Exact serialization* above. M-11c consumes the same `scripts/write-runner/` modules (`digest.mjs`, `diff.mjs`, `protected.mjs`, `symlinks.mjs`, `eligibility.mjs`) rather than reimplementing them, so a drift check can never disagree with the inspection that produced the claim.

## Related

- `docs/adr/ADR-0001-self-hosted-codex-orchestration.md`
- `docs/adr/ADR-0002-github-issue-queue-state-machine.md`
- `docs/WBS.md` (M-11a–e)
- `IMPLEMENTATION_SUMMARY.md`
