import { describe, expect, it, vi } from "vitest";

// @ts-expect-error scripts are ESM JavaScript; this test verifies its runtime exports.
import { runVerify, verifyCommands } from "../scripts/verify.mjs";

describe("verify script", () => {
  it("runs the required verification commands in fixed order", () => {
    expect(verifyCommands).toEqual([
      { command: "npm", args: ["run", "lint"] },
      { command: "npm", args: ["run", "typecheck"] },
      { command: "npm", args: ["test"] },
      { command: "npm", args: ["run", "build"] },
      { command: "npm", args: ["run", "test:smoke"] },
      { command: "git", args: ["diff", "--check"] },
    ]);
  });

  it("stops after the first failed command and returns its exit code", () => {
    const spawnSync = vi
      .fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 7 })
      .mockReturnValueOnce({ status: 0 });

    const exitCode = runVerify({ spawnSync });

    expect(exitCode).toBe(7);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it("uses spawn without shell and does not accept arbitrary commands", () => {
    const spawnSync = vi.fn().mockReturnValue({ status: 0 });

    const exitCode = runVerify({ spawnSync, argv: ["node", "verify.mjs", "echo", "no"] });

    expect(exitCode).toBe(2);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("streams stdout and stderr through stdio inheritance", () => {
    const spawnSync = vi.fn().mockReturnValue({ status: 0 });

    runVerify({ spawnSync });

    expect(spawnSync).toHaveBeenCalledWith("npm", ["run", "lint"], {
      cwd: expect.any(String),
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });
  });
});
