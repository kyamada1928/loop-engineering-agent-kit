# Fleet Onboarding

L-3 Repository Onboarding decides whether a Fleet Registry entry can become `ACTIVE`.

```text
DISCOVERED
→ ONBOARDING
→ inspect repository
→ check required configuration
→ run trusted baseline verification
→ ACTIVE or BLOCKED
```

L-3 does not mutate consumer repositories or GitHub state. Missing `AGENTS.md`, `.agent-kit.yml`, lifecycle labels, or verification readiness produces an onboarding plan with `actionsRequired`; it does not create files or labels.

## ACTIVE Criteria

- GitHub owner/repo identity matches the Fleet Registry.
- Local realpath matches the Fleet Registry.
- Checkout is on the default branch.
- No symlink escape or security blocker is detected.
- Project type is supported for activation.
- `AGENTS.md` exists and is non-empty.
- `.agent-kit.yml` is valid for trusted automation and defines `verificationCommands` as argv arrays.
- Required lifecycle labels exist.
- Doctor passes.
- Trusted baseline verification passes.
- Required isolated parity passes.
- Repository is not `DISABLED`.

## BLOCKED Reason Codes

- `IDENTITY_DRIFT`
- `PATH_DRIFT`
- `NOT_CANONICAL_CHECKOUT`
- `UNSUPPORTED_PROJECT`
- `MISSING_AGENTS`
- `INVALID_AGENTS`
- `MISSING_AGENT_CONFIG`
- `INVALID_AGENT_CONFIG`
- `MISSING_GITHUB_LABELS`
- `DOCTOR_FAILED`
- `VERIFICATION_FAILED`
- `ISOLATED_PARITY_FAILED`
- `SECURITY_POLICY_FAILED`
- `DISABLED`
- `UNKNOWN`

Raw command output, secrets, Issue bodies, PR bodies, source code, arbitrary shell commands, and untrusted prompts are not persisted in onboarding plans or registry reason codes.

## Bulk Onboarding

L-4 bulk onboarding re-runs Fleet Discovery, registers eligible repositories as `DISCOVERED` when missing, transitions each repository independently through `ONBOARDING`, and records `ACTIVE` or `BLOCKED`.

Allowed L-4 mutations:

- actual local Fleet Registry
- missing GitHub lifecycle labels from the fixed trusted set

Forbidden L-4 mutations:

- consumer repository main commits
- dirty checkout cleanup/reset/stash
- production scanner changes
- repo map / allowlist authorization changes

Current L-4 inventory:

- `kyamada1928/BookShelf`: `ACTIVE`
- `kyamada1928/MapAlbum`: `BLOCKED` (`DIRTY_CANONICAL_CHECKOUT`)
