import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { doctorExitCode, runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-doctor-${prefix}-`));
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

describe("runDoctor", () => {
  it("accepts Python projects with trusted argv verification and no GitHub workflow", async () => {
    const dir = await makeTempDir("python");
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.2.1"',
        "project:",
        "  type: python",
        "  packageManager: none",
        "  buildSystem: none",
        "  dependencyManager: none",
        "commands: {}",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - ./verify.sh",
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "permissions:",
        "  writablePaths:",
        "    - scripts/**",
        "    - tests/**",
        "  protectedPaths:",
        "    - .env*",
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

    const report = await runDoctor({ cwd: dir });
    expect(report.summary.fail).toBe(0);
    expect(doctorExitCode(report)).toBe(0);
    expect(
      report.findings.some((item) => item.code === "config.schema" && item.severity === "PASS"),
    ).toBe(true);
    expect(
      report.findings.some((item) => item.code === "workflow.exists" && item.severity === "WARN"),
    ).toBe(true);
  });

  it("rejects malformed trusted verification commands", async () => {
    const dir = await makeTempDir("badverify");
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.2.1"',
        "project:",
        "  type: python",
        "  packageManager: none",
        "commands: {}",
        "verificationCommands:",
        "  - id: verify",
        "    argv: []",
        "permissions:",
        "  writablePaths:",
        "    - scripts/**",
        "  protectedPaths:",
        "    - .env*",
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

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(false);
    expect(
      report.findings.some((item) => item.code === "config.schema" && item.severity === "FAIL"),
    ).toBe(true);
  });

  it("passes on a healthy initialized project", async () => {
    const dir = await makeTempDir("ok");
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "ok",
        scripts: {
          lint: "eslint .",
          test: "vitest run",
          build: "tsc",
        },
      }),
    );
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");
    await runInit({ cwd: dir, yes: true });

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(true);
    expect(doctorExitCode(report)).toBe(0);
    expect(report.summary.fail).toBe(0);
    // Temp fixtures are usually outside a git work tree; WARN is acceptable.
    expect(
      report.findings.some((item) => item.code === "git.repo" && item.severity === "WARN"),
    ).toBe(true);
  });

  it("fails when config is missing", async () => {
    const dir = await makeTempDir("missing");
    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(false);
    expect(doctorExitCode(report)).toBe(1);
    expect(report.findings.some((item) => item.code === "config.exists" && item.severity === "FAIL")).toBe(
      true,
    );
  });

  it("fails on invalid YAML", async () => {
    const dir = await makeTempDir("badyaml");
    await fs.writeFile(path.join(dir, ".agent-kit.yml"), "project: [\n");
    await fs.writeFile(path.join(dir, "AGENTS.md"), "# Agent Instructions\n");
    await fs.mkdir(path.join(dir, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(dir, ".github/workflows/agent.yml"), "name: x\n");

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(false);
    expect(
      report.findings.some((item) => item.code === "config.yaml" && item.severity === "FAIL"),
    ).toBe(true);
  });

  it("fails when commands reference undefined scripts", async () => {
    const dir = await makeTempDir("undef");
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "undef", scripts: {} }));
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.1.0"',
        "project:",
        "  type: nodejs",
        "  packageManager: npm",
        "commands:",
        "  install: npm install",
        "  lint: npm run lint",
        "permissions:",
        "  writablePaths:",
        "    - src/**",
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
      report.findings.some((item) => item.code === "commands.undefined" && item.severity === "FAIL"),
    ).toBe(true);
  });

  it("fails when protectedPaths omit .env and workflows", async () => {
    const dir = await makeTempDir("prot");
    await fs.writeFile(
      path.join(dir, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        'agentKitVersion: "0.1.0"',
        "project:",
        "  type: generic",
        "  packageManager: npm",
        "commands:",
        "  install: npm install",
        "permissions:",
        "  writablePaths:",
        "    - docs/**",
        "  protectedPaths:",
        "    - node_modules/**",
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
      report.findings.some((item) => item.code === "permissions.env" && item.severity === "FAIL"),
    ).toBe(true);
    expect(
      report.findings.some(
        (item) => item.code === "permissions.workflows" && item.severity === "FAIL",
      ),
    ).toBe(true);
  });

  it("supports JSON-shaped report output", async () => {
    const dir = await makeTempDir("json");
    const report = await runDoctor({ cwd: dir, json: true });
    const serialized = JSON.stringify(report);
    expect(serialized).toContain('"findings"');
    expect(serialized).toContain('"summary"');
    expect(report.ok).toBe(false);
    expect(doctorExitCode(report)).toBe(1);
  });
});
