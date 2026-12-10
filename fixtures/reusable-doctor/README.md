# reusable-doctor fixtures

Local and GitHub Actions fixtures for the reusable agent doctor workflow.

| Fixture | Expected reusable workflow result |
| --- | --- |
| `healthy` | success (WARN allowed) |
| `missing-config` | failure (config file missing) |
| `missing-agents` | failure (AGENTS.md missing) |
| `invalid-yaml` | failure (doctor FAIL / invalid YAML) |
| `doctor-fail` | failure (permissions.env FAIL) |

These fixtures are for diagnostic workflow tests only. They are not application source.
