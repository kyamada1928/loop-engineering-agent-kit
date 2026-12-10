import path from "node:path";
import { parse as parseYaml } from "yaml";
import { SUPPORTED_SCHEMA_VERSIONS } from "../config/defaults.js";
import { agentKitConfigSchema } from "../schemas/agent-kit-config.js";
import type { DoctorFinding, DoctorReport, DoctorSeverity } from "../types/index.js";
import { pathExists, readJsonFile, readTextFile, resolveSafePath } from "../utils/filesystem.js";
import { getGitStatus } from "../utils/git.js";
import { printBlank, printError, printInfo } from "../utils/output.js";
import { probePackageManagerAvailability } from "../utils/package-manager-probe.js";
import { detectAppleSignals } from "../detectors/apple.js";
import { listXcodeSchemes, probeBinary } from "../utils/xcodebuild.js";
import type { ParsedAgentKitConfig } from "../schemas/agent-kit-config.js";

export interface DoctorOptions {
  json?: boolean;
  cwd?: string;
}

interface PackageJsonScripts {
  scripts?: Record<string, string>;
}

function finding(
  code: string,
  severity: DoctorSeverity,
  message: string,
  details?: string,
): DoctorFinding {
  const item: DoctorFinding = { code, severity, message };
  if (details !== undefined) {
    item.details = details;
  }
  return item;
}

function summarize(findings: DoctorFinding[]): DoctorReport["summary"] {
  return {
    pass: findings.filter((item) => item.severity === "PASS").length,
    warn: findings.filter((item) => item.severity === "WARN").length,
    fail: findings.filter((item) => item.severity === "FAIL").length,
  };
}

function protectsEnv(patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const normalized = pattern.replace(/^\.\//, "");
    return (
      normalized === ".env" ||
      normalized === ".env*" ||
      normalized === "**/.env" ||
      normalized === "**/.env*" ||
      normalized.startsWith(".env")
    );
  });
}

function protectsGithubWorkflows(patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const normalized = pattern.replace(/^\.\//, "");
    return (
      normalized === ".github/workflows/**" ||
      normalized === ".github/workflows/*" ||
      normalized === ".github/**" ||
      normalized === "**/.github/workflows/**"
    );
  });
}

function patternsConflict(writable: string[], protectedPaths: string[]): string[] {
  const conflicts: string[] = [];
  for (const writePattern of writable) {
    for (const protectedPattern of protectedPaths) {
      if (writePattern === protectedPattern) {
        conflicts.push(`${writePattern} appears in both writablePaths and protectedPaths`);
      }
    }
  }
  return conflicts;
}

function extractNpmScriptName(command: string): string | undefined {
  if (/\b(?:swift|xcodebuild)\b/.test(command)) {
    return undefined;
  }
  const runMatch = command.match(/\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+([^\s]+)/);
  if (!runMatch) {
    return undefined;
  }
  const script = runMatch[1];
  if (!script || script === "ci" || script === "install") {
    return undefined;
  }
  return script;
}

function hasPbxprojApprovalCoverage(patterns: string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => pattern.includes("project.pbxproj"));
}

function hasApprovalRequiredCoverage(patterns: string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }
  return (
    hasPbxprojApprovalCoverage(patterns) &&
    patterns.some((pattern) => pattern.includes("*.xcconfig") || pattern.includes(".xcconfig")) &&
    patterns.some(
      (pattern) => pattern.includes("*.entitlements") || pattern.includes(".entitlements"),
    )
  );
}

function writableIncludesBuildArtifacts(writable: string[]): string[] {
  const bad = ["DerivedData/**", "build/**", ".build/**", "**/DerivedData/**", "**/.build/**"];
  return writable.filter(
    (pattern) =>
      bad.includes(pattern) ||
      pattern === "DerivedData/**" ||
      pattern.includes(".build") ||
      pattern.includes("DerivedData"),
  );
}

function writableIncludesSecrets(writable: string[]): string[] {
  return writable.filter((pattern) => {
    const normalized = pattern.replace(/\\/g, "/");
    return (
      normalized.includes("Secrets.xcconfig") ||
      normalized.includes("Secrets.local.xcconfig") ||
      normalized.includes("*.mobileprovision")
    );
  });
}

function protectsSecrets(protectedPaths: string[]): boolean {
  return (
    protectedPaths.some((pattern) => pattern.includes("Secrets.xcconfig")) &&
    protectedPaths.some((pattern) => pattern.includes(".build"))
  );
}

async function appendAppleDoctorFindings(
  rootDir: string,
  config: ParsedAgentKitConfig,
  findings: DoctorFinding[],
): Promise<void> {
  const projectType = config.project.type;
  if (projectType !== "ios" && projectType !== "swift") {
    return;
  }

  const apple = await detectAppleSignals(rootDir);

  if (config.project.hasPackageSwift || apple.hasPackageSwift) {
    const packageSwift = path.join(rootDir, "Package.swift");
    if (await pathExists(packageSwift)) {
      try {
        await readTextFile(packageSwift);
        findings.push(finding("apple.packageSwift", "PASS", "Package.swift is readable"));
      } catch (error) {
        findings.push(
          finding(
            "apple.packageSwift",
            "FAIL",
            "Package.swift exists but could not be read",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    } else if (config.project.hasPackageSwift) {
      findings.push(
        finding("apple.packageSwift", "FAIL", "Config claims Package.swift but file is missing"),
      );
    }
  }

  if (projectType === "ios") {
    if (apple.xcodeProjects.length === 0 && apple.xcodeWorkspaces.length === 0) {
      findings.push(
        finding(
          "apple.xcodeContainer",
          "FAIL",
          "iOS project type requires an .xcodeproj or independent .xcworkspace",
        ),
      );
    } else {
      findings.push(
        finding(
          "apple.xcodeContainer",
          "PASS",
          `Found ${apple.xcodeProjects.length} project(s) and ${apple.xcodeWorkspaces.length} independent workspace(s)`,
        ),
      );
    }

    if (config.project.xcodeProject) {
      const configuredProject = path.join(rootDir, config.project.xcodeProject);
      if (await pathExists(configuredProject)) {
        findings.push(
          finding(
            "apple.configuredProject",
            "PASS",
            `Configured Xcode project exists: ${config.project.xcodeProject}`,
          ),
        );
      } else {
        findings.push(
          finding(
            "apple.configuredProject",
            "FAIL",
            `Configured Xcode project does not exist: ${config.project.xcodeProject}`,
          ),
        );
      }
    }
  }

  if (apple.xcodeProjects.length > 1) {
    findings.push(
      finding(
        "apple.multipleProjects",
        "WARN",
        `Multiple Xcode projects detected: ${apple.xcodeProjects.join(", ")}`,
      ),
    );
  }
  if (apple.xcodeWorkspaces.length > 1) {
    findings.push(
      finding(
        "apple.multipleWorkspaces",
        "WARN",
        `Multiple independent workspaces detected: ${apple.xcodeWorkspaces.join(", ")}`,
      ),
    );
  }

  if (hasPbxprojApprovalCoverage(config.permissions.approvalRequiredPaths)) {
    findings.push(
      finding(
        "permissions.pbxprojApproval",
        "PASS",
        "approvalRequiredPaths covers project.pbxproj",
      ),
    );
  } else {
    findings.push(
      finding(
        "permissions.pbxprojApproval",
        "FAIL",
        "approvalRequiredPaths must include project.pbxproj",
      ),
    );
  }

  if (hasApprovalRequiredCoverage(config.permissions.approvalRequiredPaths)) {
    findings.push(
      finding(
        "permissions.approvalRequired",
        "PASS",
        "approvalRequiredPaths covers pbxproj/xcconfig/entitlements patterns",
      ),
    );
  } else {
    findings.push(
      finding(
        "permissions.approvalRequired",
        "FAIL",
        "approvalRequiredPaths is missing required Apple project control-file patterns",
      ),
    );
  }

  const badWritable = writableIncludesBuildArtifacts(config.permissions.writablePaths);
  if (badWritable.length > 0) {
    findings.push(
      finding(
        "permissions.buildArtifactsWritable",
        "FAIL",
        `writablePaths includes build artifacts: ${badWritable.join(", ")}`,
      ),
    );
  } else {
    findings.push(
      finding(
        "permissions.buildArtifactsWritable",
        "PASS",
        "writablePaths does not include DerivedData/build/.build",
      ),
    );
  }

  const secretWritable = writableIncludesSecrets(config.permissions.writablePaths);
  if (secretWritable.length > 0) {
    findings.push(
      finding(
        "permissions.secretsWritable",
        "FAIL",
        `writablePaths includes secret/signing paths: ${secretWritable.join(", ")}`,
      ),
    );
  } else if (protectsSecrets(config.permissions.protectedPaths)) {
    findings.push(
      finding(
        "permissions.secretsProtected",
        "PASS",
        "protectedPaths covers Secrets.xcconfig and .build/**",
      ),
    );
  } else {
    findings.push(
      finding(
        "permissions.secretsProtected",
        "FAIL",
        "protectedPaths must cover Secrets.xcconfig and .build/**",
      ),
    );
  }

  if (!config.project.scheme) {
    findings.push(
      finding(
        "apple.scheme",
        "WARN",
        "Xcode scheme is not set in config; xcodebuild execution remains incomplete",
      ),
    );
  } else {
    findings.push(
      finding("apple.scheme", "PASS", `Scheme is configured: ${config.project.scheme}`),
    );
  }

  if (config.project.sharedScheme === false || (!apple.sharedScheme && config.project.scheme)) {
    findings.push(
      finding(
        "apple.sharedScheme",
        "WARN",
        "Shared Scheme is missing; CI reproducibility may be limited",
      ),
    );
  } else if (config.project.sharedScheme === true || apple.sharedScheme) {
    findings.push(finding("apple.sharedScheme", "PASS", "Shared Scheme detected"));
  }

  if (!apple.hasTestEvidence) {
    findings.push(
      finding(
        "apple.testTargets",
        "WARN",
        "No test target or test plan was detected",
      ),
    );
  } else {
    findings.push(
      finding("apple.testTargets", "PASS", "Test target / test plan evidence detected"),
    );
  }

  if (!config.commands.test) {
    findings.push(
      finding(
        "apple.testCommand",
        "WARN",
        "test command is unset (expected when no test targets exist)",
      ),
    );
  } else if (!apple.hasTestEvidence) {
    findings.push(
      finding(
        "apple.testCommand",
        "FAIL",
        "test command is configured but no test target or test plan was detected",
        config.commands.test,
      ),
    );
  } else {
    findings.push(finding("apple.testCommand", "PASS", "test command matches detected tests"));
  }

  if (config.project.buildDestination || config.commands.build?.includes("-destination")) {
    findings.push(
      finding(
        "apple.buildDestination",
        "PASS",
        "Build destination is configured",
        config.project.buildDestination ?? "present in build command",
      ),
    );
  } else if (config.commands.build?.includes("xcodebuild")) {
    findings.push(
      finding(
        "apple.buildDestination",
        "FAIL",
        "xcodebuild build command is missing a -destination",
      ),
    );
  }

  if (apple.swift && !apple.swift.fromDescribe) {
    findings.push(
      finding(
        "apple.swiftMetadata",
        "WARN",
        "Some Package.swift metadata could not be loaded via swift package describe",
        apple.swift.note,
      ),
    );
  } else if (apple.swift?.fromDescribe) {
    findings.push(
      finding("apple.swiftMetadata", "PASS", "Package.swift metadata loaded via swift package describe"),
    );
  }

  if (process.platform !== "darwin") {
    findings.push(
      finding(
        "apple.executionOs",
        "WARN",
        "iOS/Swift build and test require macOS (iOS build is macOS-only); static config validation continues on this OS",
      ),
    );
    return;
  }

  findings.push(finding("apple.executionOs", "PASS", "Host OS is macOS"));

  const swiftProbe = await probeBinary("swift", ["--version"]);
  if (swiftProbe.available) {
    findings.push(finding("apple.swift", "PASS", "swift is available"));
  } else {
    findings.push(
      finding("apple.swift", "WARN", "swift was not found on PATH", swiftProbe.detail),
    );
  }

  const xcodeProbe = await probeBinary("xcodebuild", ["-version"]);
  if (xcodeProbe.available) {
    findings.push(finding("apple.xcodebuild", "PASS", "xcodebuild is available"));
  } else {
    findings.push(
      finding(
        "apple.xcodebuild",
        "FAIL",
        "xcodebuild is required on macOS for iOS projects but was not found on PATH",
        xcodeProbe.detail,
      ),
    );
  }

  const container =
    config.project.xcodeWorkspace ??
    config.project.xcodeProject ??
    apple.selectedWorkspace ??
    apple.selectedProject;
  if (container && xcodeProbe.available) {
    const listed = await listXcodeSchemes(rootDir, container);
    if (listed.ok) {
      findings.push(
        finding(
          "apple.schemeList",
          "PASS",
          `xcodebuild listed ${listed.schemes.length} scheme(s)`,
        ),
      );
      if (config.project.scheme && !listed.schemes.includes(config.project.scheme)) {
        findings.push(
          finding(
            "apple.configuredScheme",
            "FAIL",
            `Configured scheme "${config.project.scheme}" was not returned by xcodebuild -list`,
          ),
        );
      } else if (config.project.scheme) {
        findings.push(
          finding(
            "apple.configuredScheme",
            "PASS",
            `Configured scheme "${config.project.scheme}" is available`,
          ),
        );
      }
    } else {
      findings.push(
        finding(
          "apple.schemeList",
          "WARN",
          "Could not list schemes via xcodebuild",
          listed.note,
        ),
      );
    }
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const findings: DoctorFinding[] = [];

  // Node.js version
  const major = Number(process.versions.node.split(".")[0] ?? "0");
  if (major >= 22) {
    findings.push(
      finding("node.version", "PASS", `Node.js ${process.versions.node} meets >=22`),
    );
  } else {
    findings.push(
      finding(
        "node.version",
        "FAIL",
        `Node.js ${process.versions.node} is below required >=22`,
      ),
    );
  }

  // Git repository
  const gitStatus = await getGitStatus(rootDir);
  if (gitStatus.isRepo) {
    findings.push(finding("git.repo", "PASS", "Inside a Git repository"));
    if (gitStatus.hasUncommittedChanges) {
      findings.push(
        finding(
          "git.dirty",
          "WARN",
          "Working tree has uncommitted changes",
        ),
      );
    } else {
      findings.push(finding("git.clean", "PASS", "Working tree is clean"));
    }
  } else {
    findings.push(finding("git.repo", "WARN", "Not inside a Git repository"));
  }

  const configRelative = ".agent-kit.yml";
  const agentsRelative = "AGENTS.md";
  const workflowRelative = ".github/workflows/agent.yml";

  const configPath = resolveSafePath(rootDir, configRelative);
  const agentsPath = resolveSafePath(rootDir, agentsRelative);
  const workflowPath = resolveSafePath(rootDir, workflowRelative);

  if (!(await pathExists(configPath))) {
    findings.push(finding("config.exists", "FAIL", `${configRelative} is missing`));
  } else {
    findings.push(finding("config.exists", "PASS", `${configRelative} exists`));

    let raw: string;
    try {
      raw = await readTextFile(configPath);
    } catch (error) {
      findings.push(
        finding(
          "config.readable",
          "FAIL",
          `Failed to read ${configRelative}`,
          error instanceof Error ? error.message : String(error),
        ),
      );
      raw = "";
    }

    if (raw) {
      let parsedUnknown: unknown;
      try {
        parsedUnknown = parseYaml(raw);
        findings.push(finding("config.yaml", "PASS", `${configRelative} parses as YAML`));
      } catch (error) {
        findings.push(
          finding(
            "config.yaml",
            "FAIL",
            `${configRelative} is not valid YAML`,
            error instanceof Error ? error.message : String(error),
          ),
        );
        parsedUnknown = undefined;
      }

      if (parsedUnknown !== undefined) {
        const parsed = agentKitConfigSchema.safeParse(parsedUnknown);
        if (!parsed.success) {
          findings.push(
            finding(
              "config.schema",
              "FAIL",
              `${configRelative} failed schema validation`,
              parsed.error.issues.map((issue) => issue.message).join("; "),
            ),
          );
        } else {
          findings.push(finding("config.schema", "PASS", `${configRelative} matches schema`));

          if (
            !(SUPPORTED_SCHEMA_VERSIONS as readonly number[]).includes(
              parsed.data.schemaVersion,
            )
          ) {
            findings.push(
              finding(
                "config.schemaVersion",
                "FAIL",
                `Unsupported schemaVersion: ${parsed.data.schemaVersion}`,
                `Supported: ${SUPPORTED_SCHEMA_VERSIONS.join(", ")}`,
              ),
            );
          } else {
            findings.push(
              finding(
                "config.schemaVersion",
                "PASS",
                `schemaVersion ${parsed.data.schemaVersion} is supported`,
              ),
            );
          }

          const packageJsonPath = path.join(rootDir, "package.json");
          let packageScripts: Record<string, string> = {};
          if (await pathExists(packageJsonPath)) {
            try {
              const pkg = await readJsonFile<PackageJsonScripts>(packageJsonPath);
              packageScripts = pkg.scripts ?? {};
            } catch {
              findings.push(
                finding(
                  "package.scripts",
                  "WARN",
                  "Could not parse package.json while validating commands",
                ),
              );
            }
          }

          for (const [key, command] of Object.entries(parsed.data.commands)) {
            if (key === "install" || typeof command !== "string") {
              continue;
            }
            const scriptName = extractNpmScriptName(command);
            if (!scriptName) {
              continue;
            }
            if (!(scriptName in packageScripts)) {
              findings.push(
                finding(
                  "commands.undefined",
                  "FAIL",
                  `Command "${key}" references undefined script "${scriptName}"`,
                  command,
                ),
              );
            }
          }

          if (
            !findings.some(
              (item) => item.code === "commands.undefined" && item.severity === "FAIL",
            )
          ) {
            findings.push(
              finding(
                "commands.defined",
                "PASS",
                "Configured package scripts exist in package.json (when applicable)",
              ),
            );
          }

          const conflicts = patternsConflict(
            parsed.data.permissions.writablePaths,
            parsed.data.permissions.protectedPaths,
          );
          if (conflicts.length > 0) {
            for (const conflict of conflicts) {
              findings.push(finding("permissions.conflict", "FAIL", conflict));
            }
          } else {
            findings.push(
              finding(
                "permissions.conflict",
                "PASS",
                "No identical overlap between writablePaths and protectedPaths",
              ),
            );
          }

          if (protectsEnv(parsed.data.permissions.protectedPaths)) {
            findings.push(
              finding("permissions.env", "PASS", "protectedPaths covers .env patterns"),
            );
          } else {
            findings.push(
              finding(
                "permissions.env",
                "FAIL",
                "protectedPaths does not include .env protection",
              ),
            );
          }

          const workflowExists = await pathExists(workflowPath);
          if (protectsGithubWorkflows(parsed.data.permissions.protectedPaths)) {
            findings.push(
              finding(
                "permissions.workflows",
                "PASS",
                "protectedPaths covers .github/workflows/**",
              ),
            );
          } else if (workflowExists) {
            findings.push(
              finding(
                "permissions.workflows",
                "FAIL",
                "protectedPaths does not include .github/workflows/**",
              ),
            );
          } else {
            findings.push(
              finding(
                "permissions.workflows",
                "WARN",
                "protectedPaths does not include .github/workflows/**",
                "No agent workflow file is present; self-hosted repositories may omit GitHub workflow integration.",
              ),
            );
          }

          const pmProbe = await probePackageManagerAvailability(
            parsed.data.project.packageManager,
          );
          if (pmProbe.available) {
            findings.push(
              finding(
                "packageManager.available",
                "PASS",
                parsed.data.project.packageManager === "none"
                  ? "No Node package manager required"
                  : `Configured package manager "${parsed.data.project.packageManager}" is available`,
              ),
            );
          } else {
            findings.push(
              finding(
                "packageManager.available",
                "WARN",
                `Configured package manager "${parsed.data.project.packageManager}" was not found on PATH`,
                pmProbe.detail,
              ),
            );
          }

          await appendAppleDoctorFindings(rootDir, parsed.data, findings);
        }
      }
    }
  }

  if (await pathExists(agentsPath)) {
    findings.push(finding("agents.exists", "PASS", `${agentsRelative} exists`));
  } else {
    findings.push(finding("agents.exists", "FAIL", `${agentsRelative} is missing`));
  }

  if (await pathExists(workflowPath)) {
    findings.push(finding("workflow.exists", "PASS", `${workflowRelative} exists`));
  } else {
    findings.push(
      finding(
        "workflow.exists",
        "WARN",
        `${workflowRelative} is missing`,
        "Local self-hosted quality gate is canonical; GitHub workflow integration is optional/manual.",
      ),
    );
  }

  const summary = summarize(findings);
  return {
    ok: summary.fail === 0,
    findings,
    summary,
  };
}

export function printDoctorReport(report: DoctorReport, asJson: boolean): void {
  if (asJson) {
    printInfo(JSON.stringify(report, null, 2));
    return;
  }

  printInfo("agent-kit doctor");
  printBlank();

  for (const item of report.findings) {
    const details = item.details ? ` — ${item.details}` : "";
    printInfo(`[${item.severity}] ${item.code}: ${item.message}${details}`);
  }

  printBlank();
  printInfo(
    `Summary: ${report.summary.pass} PASS / ${report.summary.warn} WARN / ${report.summary.fail} FAIL`,
  );

  if (!report.ok) {
    printError("Doctor found failing checks.");
  }
}

export function doctorExitCode(report: DoctorReport): number {
  return report.ok ? 0 : 1;
}
