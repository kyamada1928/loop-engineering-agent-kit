export function generateGithubWorkflow(): string {
  return `# Placeholder workflow for koki-agent-kit v0.1.0
# Future: replace this job with a call to a central reusable workflow, e.g.
#   jobs:
#     agent:
#       uses: koki/agent-kit/.github/workflows/agent-reusable.yml@v1
#       with:
#         ...
#
# Intentionally safe:
# - workflow_dispatch only (no automatic Codex / issue / PR mutation)
# - contents: read
# - no secrets

name: Agent Kit Placeholder

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  verify-config:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Verify agent-kit config files
        run: |
          set -euo pipefail
          test -f .agent-kit.yml
          test -f AGENTS.md
          test -f .github/workflows/agent.yml
          echo "agent-kit config files are present."
          echo "Reusable workflow integration is not enabled in v0.1.0."
`;
}
