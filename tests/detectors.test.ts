import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectPackageManager } from "../src/detectors/package-manager.js";
import { detectProjectType } from "../src/detectors/project-type.js";
import { detectScripts } from "../src/detectors/scripts.js";
import { analyzeProject } from "../src/detectors/analyze.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-${prefix}-`));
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

describe("detectProjectType", () => {
  it("detects Next.js from dependencies", async () => {
    const dir = await makeTempDir("next-deps");
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: { next: "15.0.0", react: "19.0.0" },
      }),
    );
    await expect(detectProjectType(dir)).resolves.toBe("nextjs");
  });

  it("detects Next.js from next.config", async () => {
    const dir = await makeTempDir("next-config");
    await fs.writeFile(path.join(dir, "next.config.mjs"), "export default {};\n");
    await expect(detectProjectType(dir)).resolves.toBe("nextjs");
  });

  it("detects Node.js from package.json without next", async () => {
    const dir = await makeTempDir("node");
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "lib", scripts: { test: "vitest" } }),
    );
    await expect(detectProjectType(dir)).resolves.toBe("nodejs");
  });

  it("detects Generic when no package.json", async () => {
    const dir = await makeTempDir("generic");
    await fs.writeFile(path.join(dir, "README.md"), "# hi\n");
    await expect(detectProjectType(dir)).resolves.toBe("generic");
  });
});

describe("detectPackageManager", () => {
  it("detects pnpm", async () => {
    const dir = await makeTempDir("pnpm");
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "pnpm",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });

  it("detects yarn", async () => {
    const dir = await makeTempDir("yarn");
    await fs.writeFile(path.join(dir, "yarn.lock"), "# yarn\n");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "yarn",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });

  it("detects npm", async () => {
    const dir = await makeTempDir("npm");
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "npm",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });

  it("detects bun from bun.lockb", async () => {
    const dir = await makeTempDir("bun");
    await fs.writeFile(path.join(dir, "bun.lockb"), "binary");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "bun",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });

  it("defaults to none without package.json or lockfile", async () => {
    const dir = await makeTempDir("nolock");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "none",
      hasLockfile: false,
      hasNodeProject: false,
    });
  });

  it("defaults to npm when package.json exists without lockfile", async () => {
    const dir = await makeTempDir("pkg-only");
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "a" }));
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "npm",
      hasLockfile: false,
      hasNodeProject: true,
    });
  });

  it("prefers pnpm over npm when both lockfiles exist", async () => {
    const dir = await makeTempDir("pref");
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await fs.writeFile(path.join(dir, "package-lock.json"), "{}\n");
    await expect(detectPackageManager(dir)).resolves.toEqual({
      packageManager: "pnpm",
      hasLockfile: true,
      hasNodeProject: true,
    });
  });
});

describe("detectScripts", () => {
  it("detects known package.json scripts", async () => {
    const dir = await makeTempDir("scripts");
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          test: "vitest run",
          build: "tsc",
          format: "prettier --write .",
          "format:check": "prettier --check .",
          other: "echo hi",
        },
      }),
    );

    const result = await detectScripts(dir);
    expect(result.scripts).toEqual({
      lint: "eslint .",
      typecheck: "tsc --noEmit",
      test: "vitest run",
      build: "tsc",
      format: "prettier --write .",
      "format:check": "prettier --check .",
    });
  });

  it("returns empty scripts without package.json", async () => {
    const dir = await makeTempDir("noscripts");
    const result = await detectScripts(dir);
    expect(result.scripts).toEqual({});
  });
});

describe("analyzeProject install command", () => {
  it("uses frozen install with lockfile and fallback without", async () => {
    const withLock = await makeTempDir("with-lock");
    await fs.writeFile(path.join(withLock, "package.json"), JSON.stringify({ name: "a" }));
    await fs.writeFile(path.join(withLock, "package-lock.json"), "{}\n");
    const locked = await analyzeProject(withLock);
    expect(locked.installCommand).toBe("npm ci");

    const withoutLock = await makeTempDir("without-lock");
    await fs.writeFile(path.join(withoutLock, "package.json"), JSON.stringify({ name: "a" }));
    const unlocked = await analyzeProject(withoutLock);
    expect(unlocked.installCommand).toBe("npm install");
  });

  it("does not invent npm install for non-Node projects", async () => {
    const dir = await makeTempDir("non-node");
    await fs.writeFile(path.join(dir, "README.md"), "# hi\n");
    const profile = await analyzeProject(dir);
    expect(profile.packageManager).toBe("none");
    expect(profile.installCommand).toBeUndefined();
  });
});
