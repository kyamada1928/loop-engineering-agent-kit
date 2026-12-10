import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SwiftPlatformVersions {
  ios?: string;
  macos?: string;
  tvos?: string;
  watchos?: string;
  visionos?: string;
}

export interface SwiftPackageMetadata {
  toolsVersion?: string;
  platforms: SwiftPlatformVersions;
  hasTestTargets: boolean;
  /** True when metadata came from `swift package describe --type json`. */
  fromDescribe: boolean;
  note?: string;
}

interface SwiftDescribeJson {
  tools_version?: string;
  toolsVersion?: string;
  platforms?: Array<{ name?: string; version?: string } | string>;
  targets?: Array<{ name?: string; type?: string }>;
}

const PLATFORM_NAME_MAP: Record<string, keyof SwiftPlatformVersions> = {
  ios: "ios",
  "ios simulator": "ios",
  macos: "macos",
  maccatalyst: "macos",
  tvos: "tvos",
  watchos: "watchos",
  visionos: "visionos",
  xros: "visionos",
};

function normalizePlatformVersion(raw: string): string {
  const trimmed = raw.trim().replace(/^v/i, "").replace(/_/g, ".");
  if (/^\d+$/.test(trimmed)) {
    return `${trimmed}.0`;
  }
  return trimmed;
}

function parseToolsVersionFromManifest(source: string): string | undefined {
  const match = source.match(/^\s*\/\/\s*swift-tools-version:\s*([0-9]+(?:\.[0-9]+)*)/im);
  return match?.[1];
}

function parsePlatformsFromManifest(source: string): SwiftPlatformVersions {
  const platforms: SwiftPlatformVersions = {};
  const platformBlock = source.match(/platforms\s*:\s*\[([\s\S]*?)\]/);
  if (!platformBlock?.[1]) {
    return platforms;
  }

  const block = platformBlock[1];
  const patterns: Array<[RegExp, keyof SwiftPlatformVersions]> = [
    [/\.iOS\(\s*\.v(\d+(?:_\d+)*)\s*\)/gi, "ios"],
    [/\.macOS\(\s*\.v(\d+(?:_\d+)*)\s*\)/gi, "macos"],
    [/\.tvOS\(\s*\.v(\d+(?:_\d+)*)\s*\)/gi, "tvos"],
    [/\.watchOS\(\s*\.v(\d+(?:_\d+)*)\s*\)/gi, "watchos"],
    [/\.visionOS\(\s*\.v(\d+(?:_\d+)*)\s*\)/gi, "visionos"],
  ];

  for (const [pattern, key] of patterns) {
    const match = pattern.exec(block);
    if (match?.[1]) {
      platforms[key] = normalizePlatformVersion(match[1]);
    }
  }

  return platforms;
}

/**
 * Conservative static scan: look for `.testTarget(` declarations only.
 * Does not mutate Package.swift and does not invent targets from names alone.
 */
function hasTestTargetInManifest(source: string): boolean {
  return /\.testTarget\s*\(/.test(source);
}

function platformsFromDescribe(raw: SwiftDescribeJson["platforms"]): SwiftPlatformVersions {
  const platforms: SwiftPlatformVersions = {};
  if (!raw) {
    return platforms;
  }

  for (const entry of raw) {
    if (typeof entry === "string") {
      const match = entry.match(/^([A-Za-z]+)\s+(.+)$/);
      if (!match?.[1] || !match[2]) {
        continue;
      }
      const key = PLATFORM_NAME_MAP[match[1].toLowerCase()];
      if (key) {
        platforms[key] = normalizePlatformVersion(match[2]);
      }
      continue;
    }

    const name = entry.name?.toLowerCase();
    const version = entry.version;
    if (!name || !version) {
      continue;
    }
    const key = PLATFORM_NAME_MAP[name];
    if (key) {
      platforms[key] = normalizePlatformVersion(version);
    }
  }

  return platforms;
}

function hasTestTargetsFromDescribe(targets: SwiftDescribeJson["targets"]): boolean {
  if (!targets) {
    return false;
  }
  return targets.some((target) => {
    const type = (target.type ?? "").toLowerCase();
    return type === "test" || type === "test-target" || type.endsWith("test");
  });
}

async function describeSwiftPackage(rootDir: string): Promise<{
  ok: boolean;
  data?: SwiftDescribeJson;
  note?: string;
}> {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      note: "swift package describe is only attempted on macOS.",
    };
  }

  try {
    const { stdout } = await execFileAsync(
      "swift",
      ["package", "describe", "--type", "json"],
      {
        cwd: rootDir,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    const data = JSON.parse(stdout) as SwiftDescribeJson;
    return { ok: true, data };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const firstLine = raw.split("\n").find((line) => line.trim().length > 0) ?? raw;
    return {
      ok: false,
      note: firstLine.slice(0, 240),
    };
  }
}

/**
 * Load Package.swift metadata. Prefer `swift package describe --type json` on macOS.
 * Fall back to conservative static reads (tools-version line + platforms / testTarget markers).
 */
export async function loadSwiftPackageMetadata(
  rootDir: string,
): Promise<SwiftPackageMetadata | undefined> {
  const packagePath = path.join(rootDir, "Package.swift");
  let source: string;
  try {
    source = await fs.readFile(packagePath, "utf8");
  } catch {
    return undefined;
  }

  const described = await describeSwiftPackage(rootDir);
  if (described.ok && described.data) {
    const toolsVersion =
      described.data.tools_version ??
      described.data.toolsVersion ??
      parseToolsVersionFromManifest(source);
    const platforms = platformsFromDescribe(described.data.platforms);
    const staticPlatforms = parsePlatformsFromManifest(source);
    const mergedPlatforms: SwiftPlatformVersions = { ...staticPlatforms, ...platforms };

    return {
      ...(toolsVersion !== undefined ? { toolsVersion } : {}),
      platforms: mergedPlatforms,
      hasTestTargets: hasTestTargetsFromDescribe(described.data.targets),
      fromDescribe: true,
    };
  }

  const toolsVersion = parseToolsVersionFromManifest(source);
  const platforms = parsePlatformsFromManifest(source);
  const hasTestTargets = hasTestTargetInManifest(source);
  const noteParts = [
    "Used static Package.swift metadata (swift package describe unavailable).",
  ];
  if (described.note) {
    noteParts.push(described.note);
  }

  return {
    ...(toolsVersion !== undefined ? { toolsVersion } : {}),
    platforms,
    hasTestTargets,
    fromDescribe: false,
    note: noteParts.join(" "),
  };
}
