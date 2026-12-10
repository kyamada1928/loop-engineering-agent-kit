import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeProject } from "../src/detectors/analyze.js";
import { detectAppleSignals } from "../src/detectors/apple.js";
import { detectProjectType } from "../src/detectors/project-type.js";
import { buildConfig } from "../src/generators/config.js";
import { generateAgentsMd } from "../src/generators/agents-md.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
import { IOS_SIMULATOR_DESTINATION } from "../src/config/defaults.js";
import type { DoctorFinding } from "../src/types/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-ios-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

async function writeXcodeproj(root: string, name: string): Promise<void> {
  const projectDir = path.join(root, `${name}.xcodeproj`);
  await fs.mkdir(path.join(projectDir, "project.xcworkspace"), { recursive: true });
  await fs.writeFile(path.join(projectDir, "project.pbxproj"), "// pbxproj\n");
  await fs.writeFile(
    path.join(projectDir, "project.xcworkspace", "contents.xcworkspacedata"),
    '<?xml version="1.0"?>\n',
  );
}

async function writeSharedScheme(
  root: string,
  projectName: string,
  schemeName: string,
  options?: { withTestAction?: boolean },
): Promise<void> {
  const schemesDir = path.join(
    root,
    `${projectName}.xcodeproj`,
    "xcshareddata",
    "xcschemes",
  );
  await fs.mkdir(schemesDir, { recursive: true });
  const testAction = options?.withTestAction
    ? `<TestAction>
  <Testables>
    <TestableReference skipped="NO">
      <BuildableReference BlueprintName="${schemeName}Tests" />
    </TestableReference>
  </Testables>
</TestAction>`
    : `<TestAction buildConfiguration="Debug">
</TestAction>`;
  await fs.writeFile(
    path.join(schemesDir, `${schemeName}.xcscheme`),
    `<?xml version="1.0"?>
<Scheme>
${testAction}
</Scheme>
`,
  );
}

async function writePackageSwift(
  root: string,
  options?: { withTestTarget?: boolean; toolsVersion?: string; ios?: string },
): Promise<void> {
  const tools = options?.toolsVersion ?? "6.0";
  const ios = options?.ios ?? "17.0";
  const parts = ios.split(".");
  const major = parts[0] ?? "17";
  const minor = parts[1];
  const vLiteral =
    minor === undefined || minor === "0" ? `v${major}` : `v${major}_${minor}`;

  const testTarget = options?.withTestTarget
    ? `,
        .testTarget(
            name: "AppTests",
            dependencies: ["App"]
        )`
    : "";

  await fs.writeFile(
    path.join(root, "Package.swift"),
    `// swift-tools-version: ${tools}
import PackageDescription

let package = Package(
    name: "App",
    platforms: [
        .iOS(.${vLiteral})
    ],
    products: [
        .library(name: "App", targets: ["App"])
    ],
    targets: [
        .target(name: "App")${testTarget}
    ]
)
`,
  );
}

describe("Apple project detection", () => {
  it("detects Package.swift only as swift", async () => {
    const dir = await makeTempDir("spm");
    await writePackageSwift(dir, { withTestTarget: true });
    await expect(detectProjectType(dir)).resolves.toBe("swift");
    const profile = await analyzeProject(dir);
    expect(profile.dependencyManager).toBe("swiftpm");
    expect(profile.packageManager).toBe("none");
    expect(profile.installCommand).toBeUndefined();
    expect(profile.runCommands.resolve).toBe("swift package resolve");
    expect(profile.runCommands.test).toBe("swift test");
  });

  it("does not emit swift test when Package.swift has no test target", async () => {
    const dir = await makeTempDir("spm-notest");
    await writePackageSwift(dir, { withTestTarget: false });
    const profile = await analyzeProject(dir);
    expect(profile.runCommands.test).toBeUndefined();
    expect(profile.warnings.some((w) => w.includes("No test target"))).toBe(true);
  });

  it("detects xcodeproj only as ios", async () => {
    const dir = await makeTempDir("xcode");
    await writeXcodeproj(dir, "App");
    await expect(detectProjectType(dir)).resolves.toBe("ios");
    const profile = await analyzeProject(dir);
    expect(profile.buildSystem).toBe("xcode");
    expect(profile.packageManager).toBe("none");
    expect(profile.apple?.selectedProject).toBe("App.xcodeproj");
  });

  it("prefers ios when xcodeproj and Package.swift both exist", async () => {
    const dir = await makeTempDir("both");
    await writeXcodeproj(dir, "TonariNoHondana");
    await writePackageSwift(dir, { withTestTarget: false, toolsVersion: "6.0", ios: "17.0" });
    const profile = await analyzeProject(dir);
    expect(profile.projectType).toBe("ios");
    expect(profile.dependencyManager).toBe("swiftpm");
    expect(profile.packageManager).toBe("none");
    expect(profile.installCommand).toBeUndefined();
    expect(profile.runCommands.resolve).toBe("swift package resolve");
    expect(profile.runCommands.test).toBeUndefined();
    expect(profile.apple?.swift?.toolsVersion).toBe("6.0");
    expect(profile.apple?.swift?.platforms.ios).toBe("17.0");
    expect(profile.apple?.swift?.hasTestTargets).toBe(false);
  });

  it("does not treat project.xcworkspace as an independent workspace", async () => {
    const dir = await makeTempDir("nested-ws");
    await writeXcodeproj(dir, "App");
    const signals = await detectAppleSignals(dir);
    expect(signals.xcodeProjects).toEqual(["App.xcodeproj"]);
    expect(signals.xcodeWorkspaces).toEqual([]);
  });

  it("does not treat .build/checkouts schemes as project schemes", async () => {
    const dir = await makeTempDir("build-checkouts");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App");
    const checkoutProj = path.join(dir, ".build", "checkouts", "Dep", "Dep.xcodeproj");
    await fs.mkdir(path.join(checkoutProj, "xcshareddata", "xcschemes"), { recursive: true });
    await fs.writeFile(path.join(checkoutProj, "project.pbxproj"), "// dep\n");
    await fs.writeFile(
      path.join(checkoutProj, "xcshareddata", "xcschemes", "Dep.xcscheme"),
      "<Scheme/>\n",
    );

    const signals = await detectAppleSignals(dir);
    expect(signals.xcodeProjects).toEqual(["App.xcodeproj"]);
    expect(signals.sharedSchemes).toEqual(["App"]);
    expect(signals.sharedSchemes).not.toContain("Dep");
  });

  it("detects shared scheme true/false distinctly from scheme presence", async () => {
    const withShared = await makeTempDir("shared-yes");
    await writeXcodeproj(withShared, "App");
    await writeSharedScheme(withShared, "App", "App");
    const sharedSignals = await detectAppleSignals(withShared);
    expect(sharedSignals.sharedScheme).toBe(true);
    expect(sharedSignals.sharedSchemes).toEqual(["App"]);
    expect(sharedSignals.selectedScheme).toBe("App");

    const withoutShared = await makeTempDir("shared-no");
    await writeXcodeproj(withoutShared, "App");
    const noShared = await detectAppleSignals(withoutShared);
    expect(noShared.sharedScheme).toBe(false);
    expect(noShared.sharedSchemes).toEqual([]);
  });

  it("warns on multiple xcodeproj without auto-selecting", async () => {
    const dir = await makeTempDir("multi-proj");
    await writeXcodeproj(dir, "One");
    await writeXcodeproj(dir, "Two");
    const profile = await analyzeProject(dir);
    expect(profile.apple?.selectedProject).toBeUndefined();
    expect(profile.warnings.some((w: string) => w.includes("Multiple Xcode projects"))).toBe(
      true,
    );
    expect(profile.runCommands.build).toBeUndefined();
  });

  it("warns on multiple independent workspaces", async () => {
    const dir = await makeTempDir("multi-ws");
    await fs.mkdir(path.join(dir, "A.xcworkspace"), { recursive: true });
    await fs.mkdir(path.join(dir, "B.xcworkspace"), { recursive: true });
    const profile = await analyzeProject(dir);
    expect(profile.projectType).toBe("ios");
    expect(profile.apple?.selectedWorkspace).toBeUndefined();
    expect(profile.warnings.some((w: string) => w.includes("Multiple independent"))).toBe(true);
  });
});

describe("Test detection", () => {
  it("detects Swift test target", async () => {
    const dir = await makeTempDir("swift-test");
    await writePackageSwift(dir, { withTestTarget: true });
    const signals = await detectAppleSignals(dir);
    expect(signals.testEvidence.hasSwiftTestTargets).toBe(true);
    expect(signals.hasTestEvidence).toBe(true);
  });

  it("detects absence of Swift test target", async () => {
    const dir = await makeTempDir("swift-notest");
    await writePackageSwift(dir, { withTestTarget: false });
    const signals = await detectAppleSignals(dir);
    expect(signals.testEvidence.hasSwiftTestTargets).toBe(false);
  });

  it("detects Xcode unit-test product type in pbxproj", async () => {
    const dir = await makeTempDir("xcode-test-target");
    await writeXcodeproj(dir, "App");
    await fs.writeFile(
      path.join(dir, "App.xcodeproj", "project.pbxproj"),
      `productType = "com.apple.product-type.bundle.unit-test";\n`,
    );
    const signals = await detectAppleSignals(dir);
    expect(signals.testEvidence.hasXcodeTestTargets).toBe(true);
  });

  it("detects Tests directory and xctestplan", async () => {
    const dir = await makeTempDir("tests-dir");
    await writeXcodeproj(dir, "App");
    await fs.mkdir(path.join(dir, "AppTests"), { recursive: true });
    await fs.writeFile(path.join(dir, "App.xctestplan"), "{}\n");
    const signals = await detectAppleSignals(dir);
    expect(signals.testEvidence.hasTestsDirectories).toBe(true);
    expect(signals.testEvidence.hasTestPlans).toBe(true);
  });

  it("does not treat project name containing Tests alone as evidence", async () => {
    const dir = await makeTempDir("name-only");
    await writeXcodeproj(dir, "TestsDemo");
    const signals = await detectAppleSignals(dir);
    expect(signals.hasTestEvidence).toBe(false);
  });

  it("BookShelf-equivalent fixture does not emit test command", async () => {
    const dir = await makeTempDir("bookshelf-like");
    await writeXcodeproj(dir, "TonariNoHondana");
    await writePackageSwift(dir, { withTestTarget: false, toolsVersion: "6.0", ios: "17.0" });
    await writeSharedScheme(dir, "TonariNoHondana", "TonariNoHondana");
    await fs.mkdir(path.join(dir, "TonariNoHondana", "Resources"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "TonariNoHondana", "Resources", "Secrets.example.xcconfig"),
      "// example\n",
    );

    const profile = await analyzeProject(dir);
    const config = buildConfig(profile);
    expect(profile.projectType).toBe("ios");
    expect(config.commands.test).toBeUndefined();
    expect(config.commands.install).toBeUndefined();
    expect(config.commands.build).toContain(`-destination "${IOS_SIMULATOR_DESTINATION}"`);
    expect(config.commands.build).toContain("CODE_SIGNING_ALLOWED=NO");
    expect(config.commands.build).not.toMatch(/iPhone|UUID|[0-9A-F]{8}-[0-9A-F]{4}/i);
    expect(config.project.sharedScheme).toBe(true);
    expect(config.qualityGate).toEqual({ isolatedParity: "required" });
  });
});

describe("iOS commands", () => {
  it("emits generic iOS Simulator destination and CODE_SIGNING_ALLOWED=NO for build", async () => {
    const dir = await makeTempDir("build-cmd");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App");
    const profile = await analyzeProject(dir);
    expect(profile.runCommands.build).toBe(
      `xcodebuild -project App.xcodeproj -scheme App -destination "${IOS_SIMULATOR_DESTINATION}" CODE_SIGNING_ALLOWED=NO build`,
    );
    expect(profile.runCommands.test).toBeUndefined();
  });

  it("emits xcodebuild test only when test evidence exists", async () => {
    const dir = await makeTempDir("build-test-cmd");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App", { withTestAction: true });
    await fs.mkdir(path.join(dir, "AppTests"), { recursive: true });
    const profile = await analyzeProject(dir);
    expect(profile.runCommands.test).toContain("xcodebuild");
    expect(profile.runCommands.test).toContain(`-destination "${IOS_SIMULATOR_DESTINATION}"`);
    expect(profile.runCommands.test).toContain(" test");
    expect(profile.runCommands.test).not.toContain("CODE_SIGNING_ALLOWED=NO");
  });
});

describe("iOS config generation", () => {
  it("emits ios permissions and approvalRequiredPaths without npm install", async () => {
    const dir = await makeTempDir("cfg");
    await writeXcodeproj(dir, "App");
    await writePackageSwift(dir, { withTestTarget: false });
    const profile = await analyzeProject(dir);
    const config = buildConfig(profile);
    expect(config.project.type).toBe("ios");
    expect(config.project.packageManager).toBe("none");
    expect(config.project.dependencyManager).toBe("swiftpm");
    expect(config.project.buildSystem).toBe("xcode");
    expect(config.project.supportedExecutionOS).toEqual(["macos"]);
    expect(config.commands.install).toBeUndefined();
    expect(config.permissions.approvalRequiredPaths).toContain(
      "**/*.xcodeproj/project.pbxproj",
    );
    expect(config.permissions.approvalRequiredPaths).toContain("**/*.xcconfig");
    expect(config.permissions.approvalRequiredPaths).toContain("**/*.entitlements");
    expect(config.permissions.protectedPaths).toContain("**/Secrets.xcconfig");
    expect(config.permissions.protectedPaths).toContain("**/Secrets.local.xcconfig");
    expect(config.permissions.protectedPaths).toContain(".build/**");
    expect(config.permissions.writablePaths).not.toContain("DerivedData/**");
    expect(config.permissions.writablePaths).not.toContain(".build/**");
    expect(JSON.stringify(config)).not.toMatch(/[A-Za-z]:\\/);
    expect(JSON.stringify(config)).not.toContain("/Users/");
    expect(JSON.stringify(config)).not.toContain("/var/");
  });

  it("treats Secrets.example.xcconfig as approval-required via *.xcconfig", async () => {
    const dir = await makeTempDir("secrets-example");
    await writeXcodeproj(dir, "App");
    await fs.mkdir(path.join(dir, "Resources"), { recursive: true });
    await fs.writeFile(path.join(dir, "Resources", "Secrets.example.xcconfig"), "KEY=\n");
    const config = buildConfig(await analyzeProject(dir));
    expect(config.permissions.approvalRequiredPaths).toContain("**/*.xcconfig");
    expect(config.permissions.protectedPaths).toContain("**/Secrets.xcconfig");
    expect(config.permissions.protectedPaths).not.toContain("**/Secrets.example.xcconfig");
  });

  it("does not invent xcodebuild when scheme is unresolved", async () => {
    const dir = await makeTempDir("noscheme");
    await writeXcodeproj(dir, "App");
    const profile = await analyzeProject(dir);
    const config = buildConfig(profile);
    // Without shared scheme, non-macOS cannot resolve schemes; on macOS list may still resolve.
    if (!profile.apple?.selectedScheme) {
      expect(config.commands.build).toBeUndefined();
      expect(config.commands.test).toBeUndefined();
    }
  });

  it("documents shared scheme and test policy in AGENTS.md", async () => {
    const dir = await makeTempDir("agents");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App");
    await writePackageSwift(dir, { withTestTarget: false, ios: "17.0" });
    const profile = await analyzeProject(dir);
    const md = generateAgentsMd(profile);
    expect(md).toContain("Xcode / Swift project");
    expect(md).toContain("Shared Scheme");
    expect(md).toContain("Do not change Bundle Identifier");
    expect(md).toContain("Development Team");
    expect(md).toContain("`.agent-kit.yml`");
    expect(md).toContain("Do not run `test`");
  });
});

describe("iOS doctor", () => {
  it("reports macOS-only execution warning off darwin, and approval paths", async () => {
    const dir = await makeTempDir("doctor-ios");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App");
    await writePackageSwift(dir, { withTestTarget: false });
    await runInit({ cwd: dir, yes: true });

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(true);
    expect(
      report.findings.some((item: DoctorFinding) => item.code === "permissions.approvalRequired"),
    ).toBe(true);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "apple.sharedScheme" && item.severity === "PASS",
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "apple.testTargets" && item.severity === "WARN",
      ),
    ).toBe(true);

    if (process.platform === "darwin") {
      expect(
        report.findings.some(
          (item: DoctorFinding) => item.code === "apple.executionOs" && item.severity === "PASS",
        ),
      ).toBe(true);
    } else {
      expect(
        report.findings.some(
          (item: DoctorFinding) => item.code === "apple.executionOs" && item.severity === "WARN",
        ),
      ).toBe(true);
    }
  });

  it("warns when shared scheme is missing", async () => {
    const dir = await makeTempDir("doctor-noshared");
    await writeXcodeproj(dir, "App");
    await writePackageSwift(dir, { withTestTarget: false });
    // Write config with scheme but no shared scheme on disk.
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.2.1"',
        "project:",
        "  type: ios",
        "  packageManager: none",
        "  buildSystem: xcode",
        "  xcodeProject: App.xcodeproj",
        "  scheme: App",
        "  sharedScheme: false",
        "  buildDestination: generic/platform=iOS Simulator",
        "  hasPackageSwift: true",
        "commands:",
        "  resolve: swift package resolve",
        `  build: xcodebuild -project App.xcodeproj -scheme App -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO build`,
        "permissions:",
        "  writablePaths:",
        "    - '**/*.swift'",
        "    - '**/Tests/**'",
        "    - docs/**",
        "  protectedPaths:",
        "    - .env*",
        "    - .github/workflows/**",
        "    - DerivedData/**",
        "    - build/**",
        "    - .build/**",
        "    - '**/Secrets.xcconfig'",
        "    - '**/Secrets.local.xcconfig'",
        "    - '**/*.mobileprovision'",
        "    - '**/xcuserdata/**'",
        "  approvalRequiredPaths:",
        "    - '**/*.xcodeproj/project.pbxproj'",
        "    - '**/*.xcconfig'",
        "    - '**/*.entitlements'",
        "limits:",
        "  maxRepairAttempts: 3",
        "  maxReviewAttempts: 2",
        "  maxChangedFiles: 20",
        "  maxChangedLines: 1000",
        "  timeoutMinutes: 30",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(dir, "AGENTS.md"), "# Agent Instructions\n");
    await fs.mkdir(path.join(dir, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(dir, ".github/workflows/agent.yml"), "name: x\n");

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(true);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "apple.sharedScheme" && item.severity === "WARN",
      ),
    ).toBe(true);
  });

  it("fails when a test command exists without test evidence", async () => {
    const dir = await makeTempDir("doctor-bad-test");
    await writeXcodeproj(dir, "App");
    await writeSharedScheme(dir, "App", "App");
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.2.1"',
        "project:",
        "  type: ios",
        "  packageManager: none",
        "  buildSystem: xcode",
        "  xcodeProject: App.xcodeproj",
        "  scheme: App",
        "  sharedScheme: true",
        "  buildDestination: generic/platform=iOS Simulator",
        "commands:",
        '  test: xcodebuild -project App.xcodeproj -scheme App test',
        "permissions:",
        "  writablePaths:",
        "    - '**/*.swift'",
        "  protectedPaths:",
        "    - .env*",
        "    - .github/workflows/**",
        "    - .build/**",
        "    - '**/Secrets.xcconfig'",
        "  approvalRequiredPaths:",
        "    - '**/*.xcodeproj/project.pbxproj'",
        "    - '**/*.xcconfig'",
        "    - '**/*.entitlements'",
        "limits:",
        "  maxRepairAttempts: 3",
        "  maxReviewAttempts: 2",
        "  maxChangedFiles: 20",
        "  maxChangedLines: 1000",
        "  timeoutMinutes: 30",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(dir, "AGENTS.md"), "# Agent Instructions\n");
    await fs.mkdir(path.join(dir, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(dir, ".github/workflows/agent.yml"), "name: x\n");

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(false);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "apple.testCommand" && item.severity === "FAIL",
      ),
    ).toBe(true);
  });

  it("fails when approvalRequiredPaths are missing for ios config", async () => {
    const dir = await makeTempDir("no-approval");
    await writeXcodeproj(dir, "App");
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.2.1"',
        "project:",
        "  type: ios",
        "  packageManager: none",
        "  buildSystem: xcode",
        "commands: {}",
        "permissions:",
        "  writablePaths:",
        "    - '**/*.swift'",
        "  protectedPaths:",
        "    - .env*",
        "    - .github/workflows/**",
        "limits:",
        "  maxRepairAttempts: 3",
        "  maxReviewAttempts: 2",
        "  maxChangedFiles: 20",
        "  maxChangedLines: 1000",
        "  timeoutMinutes: 30",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(dir, "AGENTS.md"), "# Agent Instructions\n");
    await fs.mkdir(path.join(dir, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(dir, ".github/workflows/agent.yml"), "name: x\n");

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(false);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "permissions.approvalRequired" && item.severity === "FAIL",
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (item: DoctorFinding) =>
          item.code === "permissions.pbxprojApproval" && item.severity === "FAIL",
      ),
    ).toBe(true);
  });

  it("does not crash while analyzing ios fixtures on any host OS", async () => {
    const dir = await makeTempDir("cross-os");
    await writeXcodeproj(dir, "App");
    await writePackageSwift(dir, { withTestTarget: false });
    await expect(analyzeProject(dir)).resolves.toMatchObject({ projectType: "ios" });
    await expect(runInit({ cwd: dir, yes: true, dryRun: true })).resolves.toMatchObject({
      projectType: "ios",
    });
  });
});
