import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectPackageManager } from "../../src/detectors/package-manager.js";
import { parse as parseYaml } from "yaml";
import { runDoctor } from "../../src/commands/doctor.js";
import { runInit } from "../../src/commands/init.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-pm-${prefix}-`));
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

describe("package manager detection consistency", () => {
  it("detects each lockfile type the same way on every OS", async () => {
    const cases: Array<{ file: string; expected: string }> = [
      { file: "pnpm-lock.yaml", expected: "pnpm" },
      { file: "yarn.lock", expected: "yarn" },
      { file: "package-lock.json", expected: "npm" },
      { file: "bun.lock", expected: "bun" },
      { file: "bun.lockb", expected: "bun" },
    ];

    for (const item of cases) {
      const dir = await makeTempDir(item.expected);
      await fs.writeFile(path.join(dir, item.file), "lock\n");
      await expect(detectPackageManager(dir)).resolves.toEqual({
        packageManager: item.expected,
        hasLockfile: true,
        hasNodeProject: true,
      });
    }
  });

  it("defaults to none without package.json or lockfile", async () => {
    const dir = await makeTempDir("none");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "none",
      hasLockfile: false,
      hasNodeProject: false,
    });
  });

  it("prefers pnpm when multiple lockfiles exist", async () => {
    const dir = await makeTempDir("multi");
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "a\n");
    await fs.writeFile(path.join(dir, "yarn.lock"), "b\n");
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "pnpm",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });
});

describe("doctor package manager availability (soft)", () => {
  it("emits packageManager.available PASS or WARN without failing", async () => {
    const dir = await makeTempDir("doctor-pm");
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "x", scripts: { test: "echo" } }),
    );
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");
    await runInit({ cwd: dir, yes: true });

    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(true);
    const finding = report.findings.find((item) => item.code === "packageManager.available");
    expect(finding).toBeDefined();
    expect(["PASS", "WARN"]).toContain(finding?.severity);
  });
});

describe("CRLF config fixtures", () => {
  it("doctor accepts CRLF .agent-kit.yml", async () => {
    const dir = await makeTempDir("crlf");
    await runInit({ cwd: dir, yes: true });
    const yamlPath = path.join(dir, ".agent-kit.yml");
    const lf = await fs.readFile(yamlPath, "utf8");
    const crlf = lf.replace(/\n/g, "\r\n");
    await fs.writeFile(yamlPath, crlf, "utf8");

    expect(parseYaml(crlf)).toMatchObject({ schemaVersion: 1 });
    const report = await runDoctor({ cwd: dir });
    expect(report.ok).toBe(true);
  });
});
