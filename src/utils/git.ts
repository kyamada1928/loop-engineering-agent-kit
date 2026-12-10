import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitStatus {
  isRepo: boolean;
  hasUncommittedChanges: boolean;
  error?: string;
}

export async function getGitStatus(cwd: string): Promise<GitStatus> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });
  } catch (error) {
    return {
      isRepo: false,
      hasUncommittedChanges: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });
    return {
      isRepo: true,
      hasUncommittedChanges: stdout.trim().length > 0,
    };
  } catch (error) {
    return {
      isRepo: true,
      hasUncommittedChanges: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
