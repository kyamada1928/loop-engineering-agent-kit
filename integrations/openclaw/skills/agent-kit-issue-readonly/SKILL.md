---
name: agent-kit-issue-readonly
description: Run a safe isolated read-only Codex analysis for an allowlisted GitHub Issue.
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "📦",
        "requires": { "bins": ["agent-kit-openclaw-run"] },
      },
  }
---

# Agent Kit Issue Readonly

Use this skill only when the user provides exactly a repository key and a GitHub Issue number.

## Shell command (fixed)

The shell command string must be exactly one of:

```text
agent-kit-openclaw-run --repo-key <lowercase-slug> --issue <positive-integer> --dry-run
agent-kit-openclaw-run --repo-key <lowercase-slug> --issue <positive-integer>
```

Do not add, remove, or reorder shell arguments. Do not wrap with bash/zsh/sh/node/npm/npx. Do not accept a repository path from the user.

## How to call exec

Call the OpenClaw `exec` tool with:

- `command` (or `cmd` if that is the schema field name): the fixed shell command string above
- `yieldMs`: allowed and recommended (use `120000` for dry-run or analysis). This is an exec tool parameter, not part of the shell command, and does not violate the fixed-command rule

Do **not** invent unsupported exec fields. Prefer the minimal call:

```json
{
  "command": "agent-kit-openclaw-run --repo-key bookshelf --issue 8 --dry-run",
  "yieldMs": 120000
}
```

Operator config must set `tools.exec.host: "gateway"` (and keep approvals allowlist on both the repo bridge path and `~/.local/bin/agent-kit-openclaw-run`). Omit `host` in the live tool call when the schema rejects it, and rely on that config default. Do not switch to sandbox host. Do not set `security`, `ask`, `node`, `workdir`, `env`, `pty`, `elevated`, or `background` unless the live schema already requires them.

If the provider schema labels the shell string field as `cmd` instead of `command`, use that field name with the same fixed shell string and still include `yieldMs`.
If `yieldMs` is rejected by the live schema, retry once with only the shell command field and no other parameters.
Never change the shell command string to work around tool-schema differences.

## Hard denies

Do not execute bash, zsh, sh, node, npm, or npx directly. Do not generate arbitrary shell commands. Do not request workspace-write. Do not add stale-lock recovery flags by model judgment. Do not fall back to another command after failure. Do not display credentials, tokens, OAuth data, Keychain data, Issue bodies, prompts, or environment variable values. Do not refuse solely because `yieldMs` is present.

If the skill body is already available in context, do not read files to rediscover the command.

Report only the runner exit code and safe result summary. This Skill is not a security boundary; the dedicated bridge and OpenClaw exec allowlist must enforce the boundary. Skill visibility (`requires.bins`) only gates discovery/eligibility and is separate from the exec allowlist.

OpenClaw tool policy note: keep `tools.profile: "messaging"` and add `tools.alsoAllow: ["exec"]` (additive). Do not use `tools.allow: ["exec"]` alone — that is a restrictive allowlist and does not add `exec` to the messaging profile. Do not switch to the full coding profile. Exec is still constrained by the dedicated-bridge allowlist.
