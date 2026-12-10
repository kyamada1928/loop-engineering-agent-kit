import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PathEscapeError,
  assertWritableInsideRoot,
  writeTextFileSafe,
} from "../../src/utils/filesystem.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-link-${prefix}-`));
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

async function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: "file" | "dir" | "junction",
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await fs.symlink(target, linkPath, type);
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason };
  }
}

describe("symlink / junction safety", () => {
  it("allows writes through an in-root symlink", async () => {
    const root = await makeTempDir("inside");
    const realDir = path.join(root, "real");
    await fs.mkdir(realDir, { recursive: true });
    const linkDir = path.join(root, "linked");

    const created = await tryCreateSymlink(
      realDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    if (!created.ok) {
      console.warn(
        `[skip] in-root symlink/junction could not be created: ${created.reason}`,
      );
      return;
    }

    await writeTextFileSafe(root, path.join("linked", "ok.txt"), "hello\n");
    const content = await fs.readFile(path.join(realDir, "ok.txt"), "utf8");
    expect(content).toBe("hello\n");
  });

  it("rejects writes that escape via an out-of-root symlink", async () => {
    const parent = await makeTempDir("parent");
    const root = path.join(parent, "root");
    const outside = path.join(parent, "outside");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    const linkDir = path.join(root, "escape");
    const created = await tryCreateSymlink(
      outside,
      linkDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    if (!created.ok) {
      console.warn(
        `[skip] out-of-root symlink/junction could not be created: ${created.reason}`,
      );
      return;
    }

    expect(() =>
      assertWritableInsideRoot(root, path.join(linkDir, "evil.txt")),
    ).toThrow(PathEscapeError);

    await expect(
      writeTextFileSafe(root, path.join("escape", "evil.txt"), "nope\n"),
    ).rejects.toBeInstanceOf(PathEscapeError);

    await expect(fs.access(path.join(outside, "evil.txt"))).rejects.toThrow();
  });
});
