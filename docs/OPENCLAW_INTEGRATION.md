# OpenClaw Integration

## Current Runtime（post M-18）

Current production runtime:

- OpenClaw 2026.7.1-2
- `tools.exec.mode=ask`
- OpenClaw plugin installed from canonical `koki-agent-kit` main
- feature worktree dependency: none
- local shim dependency: none
- Gateway healthy
- Telegram reachable
- normal chat PASS
- M-14/M-15/M-18 hooks and interactive handler loaded

The OpenClaw 2026.3.2 notes below are historical M-9b compatibility evidence. They remain documented because they explain why the dedicated bridge, path allowlist, and installer constraints exist, but they are not the current runtime version.

M-9a added reviewable integration code. M-9b completed the live OpenClaw → Codex read-only PoC on OpenClaw 2026.3.2: Skill discovery via `metadata.openclaw.requires.bins` plus a PATH-visible `~/.local/bin` bridge symlink, messaging profile with `tools.alsoAllow: ["exec"]`, dual-path approvals, and Telegram dry-run plus normal read-only success (Codex verdict CONDITIONAL GO; BookShelf remained main / clean).

GitHub Issue automatic detection (queue, labels, transitions, duplicate-run prevention) is designed in `docs/adr/ADR-0002-github-issue-queue-state-machine.md` (M-10a). The one-shot scanner with local claim / dispatch lock / label lifecycle / dedicated bridge invocation is `scripts/issue-scanner.mjs` (M-10b/c/d; requires `AGENT_KIT_STATE_ROOT` for non-dry-run). M-10e confirmed the live BookShelf path to `agent:analyzed` on Mac mini. M-10f added the historical BookShelf-only macOS user LaunchAgent (`com.koki.agent-kit.bookshelf-scanner`, `StartInterval=300`). L-5 replaces that scheduled entry point with Fleet Scanner (`com.koki.agent-kit.fleet-scanner`, `StartInterval=300`), which reads the local Fleet Registry, scans only `ACTIVE` repositories that also pass the existing repo map / allowlist authorization boundary, selects at most one eligible Issue per cycle, and dispatches through the existing one-shot scanner path.

Fleet Scanner install planning uses `node scripts/install-fleet-scanner.mjs` and apply uses `node scripts/install-fleet-scanner.mjs --apply`; the installer writes owner-only local config and plist files but does not call `launchctl`. L-6 adds an auto-onboarding prelude to the same Fleet Scanner cycle; no second LaunchAgent is introduced. Runtime config must be a regular file owned by the current user with mode exactly `0600`. During cutover, the old BookShelf scanner and new Fleet scanner must not run simultaneously. Manual one-shot smoke should prefer `node scripts/fleet-scanner.mjs --config ~/.config/koki-agent-kit/fleet-scanner.json --dry-run`; do not create test Issues and never use `kickstart -k` as routine operation.

Production workspace write remains fail-closed unless the trusted Fleet Scanner config explicitly sets `workspaceWriteEnabled: true`. That config field is the persistent production source for `AGENT_KIT_ENABLE_WORKSPACE_WRITE=1`; Issue bodies, Telegram callbacks, dispatch metadata, and repository config cannot enable the global write kill switch.

L-8 live E2E requires at least two safe `ACTIVE` repositories before creating consumer test Issues. When only one `ACTIVE` repository exists, use synthetic multi-repo tests plus read-only runtime status and report `NO_SECOND_SAFE_ACTIVE_REPOSITORY`; do not repair dirty repositories or create arbitrary repositories to force a PASS.

Workspace housekeeping uses `node scripts/workspace-janitor.mjs --dry-run` for inspection and `node scripts/workspace-janitor.mjs --apply` only from trusted callers. Fleet production cleanup resolves the managed worktree root from the trusted Fleet Scanner runtime config; the canonical production root is `/Users/example/.local/share/koki-agent-kit/worktrees/`. `/Users/example/workplaces/.worktrees/` is reserved for developer-created worktrees and legacy evidence, not new Fleet production attempts. The janitor never removes canonical repositories, dirty worktrees, unknown directories, or unregistered paths; cleanup is limited to `git worktree remove <path>` plus best-effort `git worktree prune`.

Write automation (workspace-write, branch, commit, fixed branch push, draft PR) is designed in `docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md` (M-11a) and implemented as separate manual one-shot runners in M-11b/M-11c/M-11d. `agent:ready` remains read-only only; write requires a human `agent:write-approved` transition after `agent:analyzed`. M-10f LaunchAgent must not gain write detection.

M-15 extends the repository OpenClaw Telegram plugin with action callbacks and answer capture. The plugin claims only `ak:<opaque-token>` Telegram callbacks and active answer sessions for trusted senders. It does not claim unknown Telegram callbacks, ordinary chat, or unknown replies. Callback handling performs bounded canonical state transitions and durable request writes; it never starts long-running Codex work inside the Gateway callback.

Generic Decision Quiescence adds **DEFER** (`⏸ 保留`) for Write Approval (`approval-needed`) and Merge Approval (`pr-open`) only. DEFER parks authority without Approve/Decline/Merge: no write claim, no Codex dispatch, no label transition, no merge. Sibling pending tokens for the same gate delivery are superseded. Evidence-backed **stale** pending decisions may be reconciled to `superseded` without inventing human authority (`scripts/telegram-actions/quiescence.mjs`, dry-run CLI `quiescence-cli.mjs`). Deferred decisions may be re-delivered later when the same analysis/PR fingerprint still holds; Telegram message IDs are not authority identity.

Runtime action state lives under `AGENT_KIT_STATE_ROOT/notifications/actions/` and answer sessions under `AGENT_KIT_STATE_ROOT/notifications/answer-sessions/`. The state stores repository owner/name, Issue number, allowed actions, expiry, approval context digest, message reference, and one-time state. It does not store raw callback tokens, chat IDs, sender IDs, Issue bodies, full Telegram messages, secrets, env values, or absolute paths.

GitHub-hosted Actions are not the required gate for normal PRs. The required gate is `npm run verify` on the Mac mini. GitHub Billing limits are not increased, self-hosted GitHub Actions runners are not adopted, and no dedicated macOS user is created for a GitHub runner. The manual 3OS Matrix policy does not change the OpenClaw or Codex execution boundary.

## Components

- Bridge executable: `bin/agent-kit-openclaw-run`
- Bridge implementation: `scripts/openclaw-codex-run.mjs`
- Repository map validator: `scripts/openclaw/repo-map.mjs`
- OpenClaw Skill: `integrations/openclaw/skills/agent-kit-issue-readonly/SKILL.md`
- Installer: `scripts/install-openclaw-agent-kit.mjs`
- Example repo map: `integrations/openclaw/repo-map.example.json`
- Periodic scanner launcher: `scripts/periodic-issue-scan.mjs`
- Periodic scanner installer: `scripts/install-periodic-issue-scanner.mjs`
- Periodic scanner helpers: `scripts/periodic-scanner/`
- Fleet scanner: `scripts/fleet-scanner.mjs`
- Fleet scanner installer: `scripts/install-fleet-scanner.mjs`
- Fleet scanner helpers: `scripts/fleet-scanner/`
- Fleet auto-onboarding: `scripts/fleet-auto-onboarding.mjs`, `scripts/fleet-auto-onboarding/`

## Skill discovery (OpenClaw 2026.3.2)

OpenClaw gates Skill eligibility with `metadata.openclaw.requires.bins`. Top-level YAML keys such as `requires.executables` are ignored.

This Skill therefore declares:

```yaml
metadata:
  {
    "openclaw":
      {
        "emoji": "📦",
        "requires": { "bins": ["agent-kit-openclaw-run"] },
      },
  }
```

Skill visibility is not the security boundary. Exec allowlist + the dedicated bridge enforce the boundary.

`openclaw skills list` wraps long names across table rows. Prefer:

```bash
openclaw skills info agent-kit-issue-readonly
openclaw skills check
```

Exact `grep agent-kit-issue-readonly` against the table output can miss a ready Skill because the name wraps as `agent-kit-` / `issue-readonly`.

## Bridge Usage

```bash
agent-kit-openclaw-run --repo-key bookshelf --issue 123 --dry-run
agent-kit-openclaw-run --repo-key bookshelf --issue 123
```

The bridge accepts only:

- `--repo-key <lowercase letters, digits, hyphen>`
- `--issue <positive integer>`
- `--dry-run`

It rejects direct repository paths, arbitrary commands, prompts, actions, model flags, sandbox flags, environment-variable injection, duplicate options, unknown options, and shell metacharacters.

After validation it runs the existing M-8 runner with `shell: false`:

```bash
node scripts/codex-run.mjs issue-readonly-isolated \
  --repo "<resolved-allowlisted-repo>" \
  --issue "123"
```

With `--dry-run`, the same fixed invocation appends `--dry-run`.

## Repository Map

Set `AGENT_KIT_OPENCLAW_REPO_MAP_FILE` to an absolute path outside Git-managed files:

```json
{
  "schemaVersion": 1,
  "repositories": {
    "bookshelf": "/absolute/path/to/BookShelf"
  }
}
```

The map file must be an existing regular non-symlink JSON file. Unknown fields are rejected. Keys must match `[a-z0-9-]+`. Repository paths must be absolute and are realpath-normalized. The resolved repository must also be present in `AGENT_KIT_ALLOWED_REPOS`.

## Installer

Dry-run is the default and does not write files:

```bash
node scripts/install-openclaw-agent-kit.mjs --dry-run
node scripts/install-openclaw-agent-kit.mjs
```

Dry-run prints:

- Skill destination
- Bridge source path
- Bridge local-bin symlink destination (`~/.local/bin/agent-kit-openclaw-run`)
- PATH eligibility for `agent-kit-openclaw-run`
- Approvals target path (repo bridge path)
- Required environment variable names
- Whether a Gateway restart is needed after apply

It does not print tokens, OAuth data, repo map contents, allowlist values, Keychain data, Issue body, Codex prompt, or `.env` contents.

Apply must be explicit:

```bash
node scripts/install-openclaw-agent-kit.mjs --apply
```

Apply does:

1. Copy/update the managed Skill under `~/.openclaw/skills/agent-kit-issue-readonly/SKILL.md`
2. Create/verify a symlink at `~/.local/bin/agent-kit-openclaw-run` → repo `bin/agent-kit-openclaw-run`

Apply does not:

- Edit live approvals
- Allowlist generic shells/interpreters
- Write `argPattern`, `tools.exec.mode`, or `openclaw exec-policy` into live config
- Overwrite an unmanaged Skill or a non-symlink/local-bin conflict
- Restart the Gateway automatically

If this repository is moved or deleted, the `~/.local/bin` symlink breaks and the Skill becomes ineligible until the installer is re-applied from the new location (or the symlink is removed).

Gateway LaunchAgent PATH on this host already includes `~/.local/bin`. After apply, restart Gateway so the process reloads Skill metadata:

```bash
openclaw gateway restart
```

## Tool profile (required for live runs)

OpenClaw local onboarding defaults to `tools.profile: "messaging"`. That profile does **not** include `exec`, so the agent cannot run the dedicated bridge even when:

- the Skill is Ready
- `requires.bins` is satisfied
- exec approvals allowlist the dedicated bridge only

Minimal safe tool policy for M-9b:

```json5
{
  tools: {
    profile: "messaging",
    alsoAllow: ["exec"],
    exec: {
      host: "gateway",
      pathPrepend: ["~/.local/bin"]
    }
  }
}
```

Notes:

- Keep `tools.profile: "messaging"` and add `tools.alsoAllow: ["exec"]`. Do **not** use `tools.allow: ["exec"]` for this — `allow` is a restrictive allowlist layer, while `alsoAllow` is the additive extension to the profile (OpenClaw 2026.3.2).
- Do not switch to the full coding profile.
- Set `tools.exec.host: "gateway"`. OpenClaw defaults omitted `host` to `sandbox`; with sandboxing off that fails closed.
- Set `tools.exec.pathPrepend: ["~/.local/bin"]` so `agent-kit-openclaw-run` resolves under gateway exec.
- Live Telegram messages should omit `host` in the tool call when the schema rejects it, and rely on the config default above.

Apply live with:

```bash
openclaw config unset tools.allow
openclaw config set tools.alsoAllow '["exec"]' --strict-json
openclaw config set tools.exec.host gateway
openclaw config set tools.exec.pathPrepend '["~/.local/bin"]' --strict-json
openclaw gateway restart
```

Then verify with a **new** Telegram/OpenClaw session. Prefer an explicit dry-run command in the user message so the agent does not try to `read` `SKILL.md` first.

If Telegram replies that it cannot execute commands or that `exec` is unavailable, send `/new` (or `/reset`) first, then the dry-run message in that fresh session. Stale DM history from earlier refusals (before `tools.alsoAllow: ["exec"]` / `tools.exec.host: "gateway"`) often causes the model to keep claiming tools are missing even when the live policy is correct.

Important: OpenClaw `exec` may require tool parameters such as `yieldMs` in addition to the shell command string. That is allowed. The fixed constraint is the **shell command text** (`agent-kit-openclaw-run ...`), not the exec tool envelope.

Recommended Telegram dry-run message:

```text
Use agent-kit-issue-readonly.

Call exec with ONLY these fields:
- command (or cmd): agent-kit-openclaw-run --repo-key bookshelf --issue 8 --dry-run
- yieldMs: 120000

Do not pass host/security/ask/node/workdir/env/pty/elevated/background.
Rely on operator config tools.exec.host=gateway.
The shell command string above is fixed. yieldMs is an allowed exec tool parameter.
If yieldMs is rejected by the schema, retry once with only the shell command field.
Do not read files. Do not run cat/ls/node/bash. Do not omit --dry-run.
Stop after the dry-run result.
```

Recommended Telegram normal-run message (only after dry-run succeeds):

```text
Use agent-kit-issue-readonly.

Call exec with ONLY these fields:
- command (or cmd): agent-kit-openclaw-run --repo-key bookshelf --issue 8
- yieldMs: 120000

Do not pass host/security/ask/node/workdir/env/pty/elevated/background.
Rely on operator config tools.exec.host=gateway.
The shell command string above is fixed. yieldMs is an allowed exec tool parameter.
If yieldMs is rejected by the schema, retry once with only the shell command field.
Do not read files. Do not run cat/ls/node/bash. Do not add --dry-run.
Stop after the result.
```


Do not allowlist generic interpreters or shells:

```text
bash
zsh
sh
node
npm
npx
python
osascript
codex
```

Allowlist **only** these two dedicated bridge paths (PATH symlink and repository real path). Do not allowlist generic shells or interpreters.

```text
~/workplaces/koki-agent-kit/bin/agent-kit-openclaw-run
~/.local/bin/agent-kit-openclaw-run
```

Live OpenClaw 2026.3.2 on this Mac mini uses path-only approvals:

```text
security=allowlist
ask=off
askFallback=deny
autoAllowSkills=off
```

Compact Japanese Telegram prompts (optional; English long-form above still works):

```text
agent-kit-issue-readonly を使って。

exec はこれだけ:
command: agent-kit-openclaw-run --repo-key bookshelf --issue 8 --dry-run
yieldMs: 120000

host などは付けない。他のコマンドは実行しない。結果だけ返して。
```

```text
agent-kit-issue-readonly を使って。

exec はこれだけ:
command: agent-kit-openclaw-run --repo-key bookshelf --issue 8
yieldMs: 120000

host などは付けない。他のコマンドは実行しない。結果だけ返して。
```

`argPattern`, `tools.exec.mode`, and `openclaw exec-policy` are not applied by the installer for OpenClaw 2026.3.2. Argument constraints remain enforced by the bridge. An optional anchored pattern is kept only in `scripts/openclaw/policy-template.mjs` for documentation/tests:

```text
^--repo-key [a-z0-9-]+ --issue [1-9][0-9]*( --dry-run)?$
```

## M-9b Verification

M-9b live PoC on this Mac mini is **DONE** (OpenClaw 2026.3.2, Telegram, BookShelf Issue #8):

- Skill Ready (`openclaw skills info agent-kit-issue-readonly`)
- Telegram dry-run: `dryRun=true`, `runnerExitCode=0`, Codex not started, worktree not created
- Telegram normal read-only: `dryRun=false`, `exitCode=0`, `codex-exited-zero`, Codex verdict **CONDITIONAL GO**, detached worktree create + cleanup, global lock released
- BookShelf audit: `main`, clean, no new branch / commit / PR / leftover worktree

Replay checklist for another host:

1. Create a local repo map JSON file outside this repository.
2. Export `AGENT_KIT_ALLOWED_REPOS` with the same real repository path.
3. Export `AGENT_KIT_WORKTREE_ROOT` to an absolute worktree root outside the source repository.
4. Export `AGENT_KIT_OPENCLAW_REPO_MAP_FILE` to the local repo map path.
5. Run `node scripts/install-openclaw-agent-kit.mjs --dry-run`.
6. Review Skill destination, bridge local-bin path, PATH eligibility, and approvals target path.
7. Run `node scripts/install-openclaw-agent-kit.mjs --apply`.
8. Keep OpenClaw approvals with `security=allowlist`, `ask=off`, `askFallback=deny`, `autoAllowSkills=off`. Allowlist both the repo bridge path and `~/.local/bin/agent-kit-openclaw-run` (PATH symlink). Set `tools.profile=messaging`, `tools.alsoAllow=["exec"]`, `tools.exec.host=gateway`, and `tools.exec.pathPrepend=["~/.local/bin"]` (do not use `tools.allow: ["exec"]` alone).
9. Run `openclaw config validate`.
10. Run `openclaw gateway restart` and `openclaw gateway status`.
11. Run `openclaw skills info agent-kit-issue-readonly` and `openclaw skills check`.
12. In a fresh OpenClaw/Telegram session (`/new`), first request dry-run only, then normal read-only analysis.
13. Confirm bridge log metadata, runner temporary JSON log, worktree cleanup, and absence of live source changes.

Issue auto-detection, polling, workspace-write, implementation changes, branch creation, commit, push, PR creation, and auto-merge remain out of scope for M-9b (see M-10+).
