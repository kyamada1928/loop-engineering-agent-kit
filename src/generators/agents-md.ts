import type { AgentKitConfig, ProjectProfile } from "../types/index.js";
import { buildConfig } from "./config.js";

const PROJECT_TYPE_LABEL: Record<ProjectProfile["projectType"], string> = {
  nextjs: "Next.js",
  nodejs: "Node.js",
  generic: "Generic",
  ios: "iOS / Xcode",
  swift: "Swift Package",
  python: "Python",
};

export function generateAgentsMd(
  profile: ProjectProfile,
  config: AgentKitConfig = buildConfig(profile),
): string {
  const commandLines = Object.entries(config.commands)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .map(([key, value]) => `- \`${key}\`: \`${value}\``);

  const protectedList = config.permissions.protectedPaths
    .map((pattern) => `- \`${pattern}\``)
    .join("\n");

  const writableList = config.permissions.writablePaths
    .map((pattern) => `- \`${pattern}\``)
    .join("\n");

  const approvalList = (config.permissions.approvalRequiredPaths ?? [])
    .map((pattern) => `- \`${pattern}\``)
    .join("\n");

  const appleLines: string[] = [];
  if (profile.projectType === "ios" || profile.projectType === "swift") {
    appleLines.push("- This is an Xcode / Swift project.");
    appleLines.push(`- Build system: ${profile.buildSystem}`);
    appleLines.push(`- Dependency manager: ${profile.dependencyManager}`);
    appleLines.push(
      `- Supported execution OS: ${profile.supportedExecutionOS.join(", ")} (build/test are macOS-only)`,
    );
    if (profile.apple?.selectedProject) {
      appleLines.push(`- Xcode project: \`${profile.apple.selectedProject}\``);
    }
    if (profile.apple?.selectedWorkspace) {
      appleLines.push(`- Xcode workspace: \`${profile.apple.selectedWorkspace}\``);
    }
    appleLines.push(
      `- Package.swift: ${profile.apple?.hasPackageSwift ? "detected" : "not detected"}`,
    );
    if (profile.apple?.swift?.toolsVersion) {
      appleLines.push(`- Swift tools version: ${profile.apple.swift.toolsVersion}`);
    }
    if (profile.apple?.swift?.platforms.ios) {
      appleLines.push(`- iOS deployment target: ${profile.apple.swift.platforms.ios}`);
    }
    if (profile.apple?.selectedScheme) {
      appleLines.push(`- Scheme: \`${profile.apple.selectedScheme}\``);
      appleLines.push(
        `- Shared Scheme: ${profile.apple.sharedScheme ? "yes" : "no"}`,
      );
    } else if (profile.apple && profile.apple.xcodeProjects.length > 0) {
      appleLines.push("- Scheme: unresolved (do not invent one)");
    }
    if (profile.apple?.buildDestination) {
      appleLines.push(`- Build destination: \`${profile.apple.buildDestination}\``);
    }
    appleLines.push(
      `- Test targets / test plans: ${profile.apple?.hasTestEvidence ? "detected" : "not detected"}`,
    );
  }

  const appleRules =
    profile.projectType === "ios" || profile.projectType === "swift"
      ? `
## Apple / Xcode rules

- This is an Xcode / Swift project. Build and test execution require macOS with Xcode tooling.
- Do not run \`test\` when no test target or test plan is configured in \`.agent-kit.yml\`.
- Do not change Bundle Identifier unless explicitly required and a human approves.
- Do not change Development Team unless explicitly required and a human approves.
- Do not change code signing settings unless the task explicitly requires it and a human approves.
- Do not change entitlements unless explicitly required and approved.
- Changes to \`project.pbxproj\` and \`.xcconfig\` require human approval (\`approvalRequiredPaths\`).
- Do not create Shared Schemes automatically.
- Do not invent Simulator device names or UUIDs; use the generic destination from \`.agent-kit.yml\` when present.
- Do not commit DerivedData, \`build/\`, or \`.build/\` artifacts.
- Do not modify \`Secrets.xcconfig\` / \`Secrets.local.xcconfig\` (protected).
- Canonical numerical limits and path rules live in \`.agent-kit.yml\` — do not duplicate conflicting values here.
`
      : "";

  return `# Agent Instructions

## Project profile

- Project type: ${PROJECT_TYPE_LABEL[profile.projectType]}
- Package manager: ${profile.packageManager}
${appleLines.length > 0 ? appleLines.join("\n") + "\n" : ""}
## Required commands

Use only the commands that exist for this repository:

${commandLines.length > 0 ? commandLines.join("\n") : "- (no commands detected)"}

Do not invent missing scripts, test commands, or Simulator destinations. Prefer commands from \`.agent-kit.yml\`.
${appleRules}
## Repository rules

- Do not push directly to \`main\`.
- Do not perform unrelated refactors.
- Stay within the issue or task scope.
- Do not modify \`.env\` files or secret values.
- Prefer small, reviewable changes.
- Prefer existing project conventions over introducing new patterns.

## Protected files

The following path patterns are protected. Do not modify them unless the task explicitly requires it and human review is expected:

${protectedList}

${
  approvalList.length > 0
    ? `## Approval-required files

Changes to these paths require explicit human approval:

${approvalList}
`
    : ""
}
Writable path hints (still subject to protected paths, approval-required paths, and task scope):

${writableList}

## Definition of done

- Required commands that apply to the change pass locally when feasible.
- Changes stay within task scope.
- Protected paths and secrets remain untouched.
- Approval-required paths are unchanged unless a human explicitly approved the change.
- Numerical limits (repair attempts, changed files/lines, timeouts) are defined in \`.agent-kit.yml\` and must not be duplicated here.

## Configuration source

- Canonical machine-readable settings: \`.agent-kit.yml\`
- This file describes project-specific guidance for agents.
- When this file and \`.agent-kit.yml\` disagree on limits or paths, prefer \`.agent-kit.yml\`.
`;
}
