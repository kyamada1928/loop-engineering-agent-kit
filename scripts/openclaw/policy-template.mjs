/**
 * Optional template only. OpenClaw 2026.3.2 live approvals on this host are
 * path-only and do not apply argPattern / tools.exec.mode / exec-policy schema.
 * Argument constraints are enforced by the dedicated bridge itself.
 */
export const ARG_PATTERN = "^--repo-key [a-z0-9-]+ --issue [1-9][0-9]*( --dry-run)?$";

export function buildApprovalEntry(bridgePath) {
  return {
    command: bridgePath,
    // Kept for documentation/tests. Installer must not write this into live OpenClaw 2026.3.2 config.
    argPattern: ARG_PATTERN,
    host: "gateway",
    security: "allowlist",
    // Live Mac mini policy uses ask=off with askFallback=deny.
    ask: "off",
    askFallback: "deny",
    autoAllowSkills: "off",
    strictInlineEval: true,
  };
}
