import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeProject } from "../../src/detectors/analyze.js";
import { runInit } from "../../src/commands/init.js";
import { runDoctor } from "../../src/commands/doctor.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-enc-${prefix}-`));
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

describe("UTF-8 and Japanese paths", () => {
  it("works in directories with spaces and Japanese names", async () => {
    const base = await makeTempDir("base");
    const projectDir = path.join(base, "my project", "日本語アプリ");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "日本語パッケージ",
          description: "テスト用プロジェクト",
          scripts: { test: "vitest run", lint: "eslint ." },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(path.join(projectDir, "package-lock.json"), "{}\n", "utf8");

    const profile = await analyzeProject(projectDir);
    expect(profile.projectType).toBe("nodejs");
    expect(profile.packageManager).toBe("npm");

    const result = await runInit({ cwd: projectDir, yes: true });
    expect(result.written).toHaveLength(3);

    const agents = await fs.readFile(path.join(projectDir, "AGENTS.md"), "utf8");
    expect(agents).toContain("# Agent Instructions");

    const report = await runDoctor({ cwd: projectDir });
    expect(report.ok).toBe(true);
  });

  it("reads Japanese package.json scripts correctly", async () => {
    const dir = await makeTempDir("jp-scripts");
    await fs.writeFile(
      path.join(dir, "package.json"),
      `${JSON.stringify(
        {
          name: "demo",
          scripts: {
            lint: "eslint .",
            test: "echo テスト",
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const profile = await analyzeProject(dir);
    expect(profile.scripts.test).toBe("echo テスト");
  });
});
