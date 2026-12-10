import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InitConflictError, runInit } from "../src/commands/init.js";
import { PathEscapeError, resolveSafePath } from "../src/utils/filesystem.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-init-${prefix}-`));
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

async function writePackageJson(
  dir: string,
  body: Record<string, unknown>,
): Promise<void> {
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify(body, null, 2));
}

describe("runInit", () => {
  it("scaffolds files in an empty directory (generic)", async () => {
    const dir = await makeTempDir("empty");
    const result = await runInit({ cwd: dir, yes: true });
    expect(result.projectType).toBe("generic");
    expect(result.written).toEqual([
      "AGENTS.md",
      ".agent-kit.yml",
      ".github/workflows/agent.yml",
    ]);
    for (const relative of result.written) {
      await expect(fs.access(path.join(dir, relative))).resolves.toBeUndefined();
    }
  });

  it("scaffolds a Next.js fixture", async () => {
    const dir = await makeTempDir("next");
    await writePackageJson(dir, {
      name: "next-app",
      dependencies: { next: "15.0.0" },
      scripts: {
        lint: "next lint",
        build: "next build",
        test: "vitest run",
      },
    });
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");

    const result = await runInit({ cwd: dir, yes: true });
    expect(result.projectType).toBe("nextjs");
    expect(result.packageManager).toBe("npm");

    const yaml = await fs.readFile(path.join(dir, ".agent-kit.yml"), "utf8");
    expect(yaml).toContain("type: nextjs");
    expect(yaml).toContain("install: npm ci");
    expect(yaml).toContain("lint: npm run lint");
    expect(yaml).not.toContain("typecheck:");
  });

  it("scaffolds a Node.js fixture", async () => {
    const dir = await makeTempDir("node");
    await writePackageJson(dir, {
      name: "node-lib",
      scripts: {
        lint: "eslint .",
        typecheck: "tsc --noEmit",
        test: "vitest run",
        build: "tsc",
      },
    });
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");

    const result = await runInit({ cwd: dir, yes: true });
    expect(result.projectType).toBe("nodejs");
    expect(result.packageManager).toBe("pnpm");

    const yaml = await fs.readFile(path.join(dir, ".agent-kit.yml"), "utf8");
    expect(yaml).toContain("packageManager: pnpm");
    expect(yaml).toContain("install: pnpm install --frozen-lockfile");
    expect(yaml).toContain("typecheck: pnpm typecheck");
  });

  it("dry-run does not write files", async () => {
    const dir = await makeTempDir("dry");
    await writePackageJson(dir, { name: "dry" });
    const result = await runInit({ cwd: dir, dryRun: true, yes: true });
    expect(result.written).toEqual([]);
    await expect(fs.access(path.join(dir, "AGENTS.md"))).rejects.toThrow();
    await expect(fs.access(path.join(dir, ".agent-kit.yml"))).rejects.toThrow();
  });

  it("does not overwrite existing files without --force", async () => {
    const dir = await makeTempDir("exist");
    await writePackageJson(dir, { name: "exist" });
    await fs.writeFile(path.join(dir, "AGENTS.md"), "keep me\n");

    await expect(runInit({ cwd: dir, yes: true })).rejects.toBeInstanceOf(InitConflictError);
    const content = await fs.readFile(path.join(dir, "AGENTS.md"), "utf8");
    expect(content).toBe("keep me\n");
  });

  it("force creates backups before overwrite", async () => {
    const dir = await makeTempDir("force");
    await writePackageJson(dir, { name: "force" });
    await fs.writeFile(path.join(dir, "AGENTS.md"), "old agents\n");
    await fs.writeFile(path.join(dir, ".agent-kit.yml"), "old: true\n");

    const result = await runInit({ cwd: dir, force: true, yes: true });
    expect(result.backedUp).toContain("AGENTS.md.agent-kit-backup");
    expect(result.backedUp).toContain(".agent-kit.yml.agent-kit-backup");

    const backup = await fs.readFile(path.join(dir, "AGENTS.md.agent-kit-backup"), "utf8");
    expect(backup).toBe("old agents\n");
    const next = await fs.readFile(path.join(dir, "AGENTS.md"), "utf8");
    expect(next).toContain("# Agent Instructions");
  });

  it("refuses path escape outside root", () => {
    const root = "/tmp/agent-kit-root";
    expect(() => resolveSafePath(root, "../outside.txt")).toThrow(PathEscapeError);
  });

  it("is idempotent when re-run with --force", async () => {
    const dir = await makeTempDir("idem");
    await writePackageJson(dir, {
      name: "idem",
      scripts: { test: "vitest" },
    });

    await runInit({ cwd: dir, yes: true });
    const first = await fs.readFile(path.join(dir, ".agent-kit.yml"), "utf8");
    await runInit({ cwd: dir, force: true, yes: true });
    const second = await fs.readFile(path.join(dir, ".agent-kit.yml"), "utf8");
    expect(second).toBe(first);
    await expect(fs.access(path.join(dir, ".agent-kit.yml.agent-kit-backup"))).resolves.toBeUndefined();
  });
});
