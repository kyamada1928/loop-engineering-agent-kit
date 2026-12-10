import type {
  AgentKitLimits,
  AgentKitPermissions,
  PackageManager,
  ProjectType,
} from "../types/index.js";

export const AGENT_KIT_VERSION = "0.2.1";
export const SCHEMA_VERSION = 1;
export const TEMPLATE_VERSION = "0.2.1";
export const SUPPORTED_SCHEMA_VERSIONS = [1] as const;

/** Generic iOS Simulator destination — never pin device names or UUIDs. */
export const IOS_SIMULATOR_DESTINATION = "generic/platform=iOS Simulator";

export const GENERATED_FILES = [
  "AGENTS.md",
  ".agent-kit.yml",
  ".github/workflows/agent.yml",
] as const;

export const DEFAULT_LIMITS: AgentKitLimits = {
  maxRepairAttempts: 3,
  maxReviewAttempts: 2,
  maxChangedFiles: 20,
  maxChangedLines: 1000,
  timeoutMinutes: 30,
};

const COMMON_PROTECTED_PATHS = [
  ".env*",
  ".github/workflows/**",
  "node_modules/**",
  "dist/**",
  "build/**",
  "coverage/**",
] as const;

const NEXTJS_WRITABLE_PATHS = [
  "app/**",
  "src/**",
  "components/**",
  "tests/**",
  "docs/**",
] as const;

const NODEJS_WRITABLE_PATHS = ["src/**", "tests/**", "docs/**", "scripts/**"] as const;

const GENERIC_WRITABLE_PATHS = ["docs/**"] as const;

const PYTHON_WRITABLE_PATHS = ["scripts/**", "tests/**", "docs/**"] as const;

const APPLE_WRITABLE_PATHS = ["**/*.swift", "**/Tests/**", "docs/**"] as const;

const APPLE_PROTECTED_PATHS = [
  ".env*",
  ".github/workflows/**",
  "DerivedData/**",
  "build/**",
  ".build/**",
  "**/Secrets.xcconfig",
  "**/Secrets.local.xcconfig",
  "**/*.mobileprovision",
  "**/xcuserdata/**",
] as const;

const APPLE_APPROVAL_REQUIRED_PATHS = [
  "**/*.xcodeproj/project.pbxproj",
  "**/*.xcconfig",
  "**/*.entitlements",
] as const;

export function defaultPermissionsFor(projectType: ProjectType): AgentKitPermissions {
  switch (projectType) {
    case "nextjs":
      return {
        writablePaths: [...NEXTJS_WRITABLE_PATHS],
        protectedPaths: [...COMMON_PROTECTED_PATHS],
      };
    case "nodejs":
      return {
        writablePaths: [...NODEJS_WRITABLE_PATHS],
        protectedPaths: [...COMMON_PROTECTED_PATHS],
      };
    case "ios":
    case "swift":
      return {
        writablePaths: [...APPLE_WRITABLE_PATHS],
        protectedPaths: [...APPLE_PROTECTED_PATHS],
        approvalRequiredPaths: [...APPLE_APPROVAL_REQUIRED_PATHS],
      };
    case "generic":
      return {
        writablePaths: [...GENERIC_WRITABLE_PATHS],
        protectedPaths: [...COMMON_PROTECTED_PATHS, "**/*"],
      };
    case "python":
      return {
        writablePaths: [...PYTHON_WRITABLE_PATHS],
        protectedPaths: [...COMMON_PROTECTED_PATHS, ".venv/**", ".pytest_cache/**"],
      };
  }
}

export function installCommandFor(
  packageManager: PackageManager,
  hasLockfile: boolean,
): string | undefined {
  if (packageManager === "none") {
    return undefined;
  }

  if (!hasLockfile) {
    switch (packageManager) {
      case "npm":
        return "npm install";
      case "pnpm":
        return "pnpm install";
      case "yarn":
        return "yarn install";
      case "bun":
        return "bun install";
    }
  }

  switch (packageManager) {
    case "npm":
      return "npm ci";
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return "yarn install --frozen-lockfile";
    case "bun":
      return "bun install --frozen-lockfile";
  }
}

export function runCommandFor(
  packageManager: Exclude<PackageManager, "none">,
  scriptName: string,
): string {
  switch (packageManager) {
    case "npm":
      return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
    case "pnpm":
      return `pnpm ${scriptName}`;
    case "yarn":
      return `yarn ${scriptName}`;
    case "bun":
      return `bun run ${scriptName}`;
  }
}

export function buildIosSimulatorXcodebuildCommand(options: {
  container: string;
  scheme: string;
  action: "build" | "test";
  destination?: string;
}): string {
  const flag = options.container.endsWith(".xcworkspace") ? "-workspace" : "-project";
  const destination = options.destination ?? IOS_SIMULATOR_DESTINATION;
  const parts = [
    "xcodebuild",
    flag,
    options.container,
    "-scheme",
    options.scheme,
    "-destination",
    `"${destination}"`,
  ];
  if (options.action === "build") {
    parts.push("CODE_SIGNING_ALLOWED=NO");
  }
  parts.push(options.action);
  return parts.join(" ");
}
