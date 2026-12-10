# OpenClaw Integration Assets

This directory contains reviewable OpenClaw assets for M-9a / M-9b:

- `skills/agent-kit-issue-readonly/SKILL.md`
- `repo-map.example.json`

Install with:

```bash
node scripts/install-openclaw-agent-kit.mjs --dry-run
node scripts/install-openclaw-agent-kit.mjs --apply
```

`--apply` copies/updates the managed Skill and creates `~/.local/bin/agent-kit-openclaw-run` as a symlink to the dedicated bridge. It does not edit OpenClaw approvals, restart the gateway, allowlist generic shells, or write secrets.

Live operator setup (documented in `docs/OPENCLAW_INTEGRATION.md`): `tools.profile: "messaging"` + `tools.alsoAllow: ["exec"]` (not `tools.allow`), `tools.exec.host: "gateway"`, `tools.exec.pathPrepend: ["~/.local/bin"]`, and approvals for both the repo bridge path and the `~/.local/bin` symlink. OpenClaw 2026.3.2 Skill eligibility uses `metadata.openclaw.requires.bins`. M-9b live PoC is DONE; M-10 is TODO.

Normal PR verification is `npm run verify` on the Mac mini. GitHub-hosted 3OS CI is manual and optional; billing-limit startup failures are not code failures. This repository does not increase GitHub Billing limits, create a dedicated github-runner macOS user, or adopt self-hosted GitHub Actions.
