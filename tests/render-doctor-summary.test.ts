import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const renderScript = path.join(root, "scripts", "render-doctor-summary.mjs");
const assertScript = path.join(root, "scripts", "assert-clean-worktree.mjs");
const ciScript = path.join(root, "scripts", "ci-agent-doctor.mjs");

const tempDirs: string[] = [];

function resolveNpmCliJs(): string {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (globalRoot.length > 0) candidates.push(path.join(globalRoot, "npm", "bin", "npm-cli.js"));
  } catch {
    // Keep the fixture fallback-only; the normal candidates cover most Node layouts.
  }
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not locate npm-cli.js");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-summary-${prefix}-`));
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

function runNode(script: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    env: { ...process.env, ...options.env },
  });
}

describe("render-doctor-summary.mjs", () => {
  it("succeeds for WARN-only doctor reports", async () => {
    const dir = await makeTempDir("warn");
    const reportPath = path.join(dir, "report.json");
    const summaryPath = path.join(dir, "summary.md");
    await fs.writeFile(
      reportPath,
      JSON.stringify({
        ok: true,
        findings: [
          {
            code: "apple.executionOs",
            severity: "WARN",
            message: "iOS build/test execution requires macOS",
          },
        ],
        summary: { pass: 10, warn: 1, fail: 0 },
      }),
    );

    const result = runNode(renderScript, [
      "--report",
      reportPath,
      "--exit-code",
      "0",
      "--agent-kit-version",
      "0.2.1",
      "--project-type",
      "ios",
      "--summary-file",
      summaryPath,
    ]);

    expect(result.status).toBe(0);
    const summary = await fs.readFile(summaryPath, "utf8");
    expect(summary).toContain("PASSED with WARN");
    expect(summary).toContain("apple.executionOs");
    expect(summary).toContain("| FAIL | 0 |");
  });

  it("fails when doctor report contains FAIL", async () => {
    const dir = await makeTempDir("fail");
    const reportPath = path.join(dir, "report.json");
    await fs.writeFile(
      reportPath,
      JSON.stringify({
        ok: false,
        findings: [
          {
            code: "permissions.env",
            severity: "FAIL",
            message: "protectedPaths does not cover .env patterns",
          },
        ],
        summary: { pass: 5, warn: 0, fail: 1 },
      }),
    );

    const result = runNode(renderScript, [
      "--report",
      reportPath,
      "--exit-code",
      "1",
      "--agent-kit-version",
      "0.2.1",
      "--project-type",
      "nodejs",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("doctor reported FAIL");
  });

  it("fails on invalid JSON and CLI internal errors", async () => {
    const dir = await makeTempDir("bad-json");
    const reportPath = path.join(dir, "report.json");
    const summaryPath = path.join(dir, "summary.md");
    await fs.writeFile(reportPath, "not-json");

    const result = runNode(renderScript, [
      "--report",
      reportPath,
      "--exit-code",
      "2",
      "--summary-file",
      summaryPath,
    ]);

    expect(result.status).toBe(1);
    const summary = await fs.readFile(summaryPath, "utf8");
    expect(summary).toContain("Failed to parse doctor JSON output");
  });
});

describe("assert-clean-worktree.mjs", () => {
  it("detects a dirty caller worktree", async () => {
    const dir = await makeTempDir("git");
    const init = spawnSync("git", ["init"], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    expect(init.status).toBe(0);
    spawnSync("git", ["-C", dir, "config", "user.email", "test@example.com"], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    spawnSync("git", ["-C", dir, "config", "user.name", "test"], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    await fs.writeFile(path.join(dir, "README.md"), "ok\n");
    spawnSync("git", ["-C", dir, "add", "README.md"], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    spawnSync("git", ["-C", dir, "commit", "-m", "init"], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });

    const clean = runNode(assertScript, ["--repo", dir]);
    expect(clean.status).toBe(0);

    await fs.writeFile(path.join(dir, "dirty.txt"), "x\n");
    const dirty = runNode(assertScript, ["--repo", dir]);
    expect(dirty.status).toBe(1);
    expect(dirty.stderr).toContain("working tree changed");
  });
});

async function copyFixtureToGitRepo(fixtureName: string): Promise<string> {
  const source = path.join(root, "fixtures", "reusable-doctor", fixtureName);
  const dir = await makeTempDir(`caller-${fixtureName}`);
  await fs.cp(source, dir, { recursive: true });
  const git = (args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
  expect(git(["init"]).status).toBe(0);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  expect(git(["add", "."]).status).toBe(0);
  expect(git(["commit", "-m", "fixture"]).status).toBe(0);
  return dir;
}

describe("ci-agent-doctor.mjs (local fixture)", () => {
  beforeAll(() => {
    // CI runs unit tests before `npm run build`; ensure dist/ exists for these fixtures.
    const build = spawnSync(process.execPath, [resolveNpmCliJs(), "run", "build"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
  });

  it("passes the healthy fixture with WARN allowed", async () => {
    const caller = await copyFixtureToGitRepo("healthy");
    const result = runNode(ciScript, [], {
      env: {
        AGENT_KIT_ROOT: root,
        CALLER_ROOT: caller,
        WORKING_DIRECTORY: ".",
        CONFIG_PATH: ".agent-kit.yml",
        AGENTS_PATH: "AGENTS.md",
      },
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it("fails the missing-config fixture before doctor", async () => {
    const caller = await copyFixtureToGitRepo("missing-config");
    const result = runNode(ciScript, [], {
      env: {
        AGENT_KIT_ROOT: root,
        CALLER_ROOT: caller,
        WORKING_DIRECTORY: ".",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toMatch(/Missing config file/i);
  });

  it("fails the doctor-fail fixture", async () => {
    const caller = await copyFixtureToGitRepo("doctor-fail");
    const result = runNode(ciScript, [], {
      env: {
        AGENT_KIT_ROOT: root,
        CALLER_ROOT: caller,
        WORKING_DIRECTORY: ".",
      },
    });
    expect(result.status).toBe(1);
  });
});
