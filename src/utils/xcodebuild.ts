import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface XcodeSchemeListResult {
  ok: boolean;
  schemes: string[];
  note?: string;
}

interface XcodeListJson {
  project?: { schemes?: string[] };
  workspace?: { schemes?: string[] };
}

/**
 * List schemes via xcodebuild -list -json.
 * Safe on non-macOS: returns ok=false without throwing.
 */
export async function listXcodeSchemes(
  rootDir: string,
  relativeProjectOrWorkspace: string,
): Promise<XcodeSchemeListResult> {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      schemes: [],
      note: "xcodebuild scheme listing is only available on macOS.",
    };
  }

  const absolute = path.resolve(rootDir, relativeProjectOrWorkspace);
  const args = relativeProjectOrWorkspace.endsWith(".xcworkspace")
    ? ["-list", "-json", "-workspace", absolute]
    : ["-list", "-json", "-project", absolute];

  try {
    const { stdout } = await execFileAsync("xcodebuild", args, {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as XcodeListJson;
    const schemes = [
      ...(parsed.project?.schemes ?? []),
      ...(parsed.workspace?.schemes ?? []),
    ];
    const unique = [...new Set(schemes)].sort();
    return { ok: true, schemes: unique };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const firstLine = raw.split("\n").find((line) => line.trim().length > 0) ?? raw;
    return {
      ok: false,
      schemes: [],
      note: firstLine.slice(0, 240),
    };
  }
}

export async function probeBinary(
  command: string,
  args: string[] = ["--version"],
): Promise<{ available: boolean; detail?: string }> {
  try {
    await execFileAsync(command, args, {
      encoding: "utf8",
      windowsHide: true,
    });
    return { available: true };
  } catch (error) {
    return {
      available: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
