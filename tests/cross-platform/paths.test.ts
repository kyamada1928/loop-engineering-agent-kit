import path from "node:path";
import { describe, expect, it } from "vitest";
import { isPathInsideRoot } from "../../src/utils/platform.js";
import { PathEscapeError, resolveSafePath } from "../../src/utils/filesystem.js";

describe("path containment (posix API)", () => {
  const posix = path.posix;

  it("allows nested POSIX paths", () => {
    expect(
      isPathInsideRoot("/tmp/project", "/tmp/project/src/index.ts", {
        pathApi: posix,
        caseInsensitive: false,
      }),
    ).toBe(true);
  });

  it("blocks parent traversal", () => {
    expect(
      isPathInsideRoot("/tmp/project", "/tmp/project/../outside.txt", {
        pathApi: posix,
        caseInsensitive: false,
      }),
    ).toBe(false);
  });

  it("blocks similarly named sibling directories", () => {
    expect(
      isPathInsideRoot("/tmp/project", "/tmp/project-other/file.txt", {
        pathApi: posix,
        caseInsensitive: false,
      }),
    ).toBe(false);
  });

  it("treats long nested paths as inside", () => {
    const nested = `/tmp/project/${"a/".repeat(40)}file.txt`;
    expect(
      isPathInsideRoot("/tmp/project", nested, {
        pathApi: posix,
        caseInsensitive: false,
      }),
    ).toBe(true);
  });
});

describe("path containment (win32 API unit)", () => {
  const win32 = path.win32;

  it("allows nested Windows paths", () => {
    expect(
      isPathInsideRoot("C:\\project", "C:\\project\\src\\index.ts", {
        pathApi: win32,
        caseInsensitive: true,
      }),
    ).toBe(true);
  });

  it("blocks different drive letters", () => {
    expect(
      isPathInsideRoot("C:\\project", "D:\\project\\src\\index.ts", {
        pathApi: win32,
        caseInsensitive: true,
      }),
    ).toBe(false);
  });

  it("blocks .. traversal with backslashes", () => {
    expect(
      isPathInsideRoot("C:\\project", "C:\\project\\..\\outside.txt", {
        pathApi: win32,
        caseInsensitive: true,
      }),
    ).toBe(false);
  });

  it("is tolerant of case differences on Windows", () => {
    expect(
      isPathInsideRoot("C:\\Project", "c:\\project\\SRC\\a.ts", {
        pathApi: win32,
        caseInsensitive: true,
      }),
    ).toBe(true);
  });

  it("blocks similarly named sibling directories on Windows", () => {
    expect(
      isPathInsideRoot("C:\\project", "C:\\project-extra\\file.txt", {
        pathApi: win32,
        caseInsensitive: true,
      }),
    ).toBe(false);
  });
});

describe("resolveSafePath runtime", () => {
  it("rejects .. segments using host path API", () => {
    const root = path.resolve(path.sep, "agent-kit-root");
    expect(() => resolveSafePath(root, path.join("..", "outside.txt"))).toThrow(
      PathEscapeError,
    );
  });

  it("allows nested relative paths", () => {
    const root = path.resolve(path.sep, "agent-kit-root");
    const resolved = resolveSafePath(root, path.join(".github", "workflows", "agent.yml"));
    expect(resolved).toBe(path.join(root, ".github", "workflows", "agent.yml"));
  });
});

describe("case-insensitive comparison policy", () => {
  it("does not break containment when cases differ under insensitive mode", () => {
    expect(
      isPathInsideRoot("/Users/Demo/App", "/users/demo/app/src/x.ts", {
        pathApi: path.posix,
        caseInsensitive: true,
      }),
    ).toBe(true);
  });

  it("keeps case-sensitive distinction under sensitive mode", () => {
    expect(
      isPathInsideRoot("/tmp/Project", "/tmp/project/file.txt", {
        pathApi: path.posix,
        caseInsensitive: false,
      }),
    ).toBe(false);
  });
});
