import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathEscapeError, assertWritableInsideRoot, resolveSafePath } from "../src/utils/filesystem.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fs-${prefix}-`));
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

describe("filesystem safety", () => {
  it("blocks traversal with .. segments", async () => {
    const root = await makeTempDir("root");
    expect(() => resolveSafePath(root, path.join("..", "outside.txt"))).toThrow(PathEscapeError);
  });

  it("allows nested relative paths", async () => {
    const root = await makeTempDir("root");
    expect(resolveSafePath(root, path.join(".github", "workflows", "agent.yml"))).toBe(
      path.join(root, ".github", "workflows", "agent.yml"),
    );
  });

  it("blocks absolute write targets outside root", async () => {
    const root = await makeTempDir("root");
    const outside = path.join(path.dirname(root), "outside-sibling.txt");
    expect(() => assertWritableInsideRoot(root, outside)).toThrow(PathEscapeError);
  });
});
