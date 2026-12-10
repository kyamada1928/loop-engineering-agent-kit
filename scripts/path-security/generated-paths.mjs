import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isInside } from "../codex-runner/worktree.mjs";

function normalizeRelPath(relPath) {
  return String(relPath ?? "").replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function readAgentConfig(worktreeReal) {
  const configPath = path.join(worktreeReal, ".agent-kit.yml");
  try {
    if (fs.lstatSync(configPath).isSymbolicLink()) return null;
    const parsed = parseYaml(fs.readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function trustedGeneratedPathPolicy(worktreePath, options = {}) {
  const worktreeReal = fs.realpathSync(worktreePath);
  const directories = new Set();
  const config = readAgentConfig(worktreeReal);
  if (config?.project?.type === "python" || config?.verificationEnvironment?.python?.type === "venv") {
    directories.add(".venv");
  }
  for (const entry of options.extraDirectoryNames ?? []) {
    if (typeof entry === "string" && entry.length > 0 && !entry.includes("/") && !entry.includes("\\")) {
      directories.add(entry);
    }
  }
  return { worktreeReal, directories };
}

export function isTrustedGeneratedPath(relPath, policy) {
  const normalized = normalizeRelPath(relPath);
  if (!normalized || normalized === "." || normalized.startsWith("../") || path.isAbsolute(normalized)) return false;
  const first = normalized.split("/")[0];
  return policy.directories.has(first);
}

export function isTrustedGeneratedDirectoryEntry(entryName, policy) {
  return policy.directories.has(entryName);
}

export function assertTrustedGeneratedDirectoryRootSafe(worktreeReal, directoryPath, reasonCode = "symlink-escape-detected") {
  const absolute = path.resolve(directoryPath);
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink()) {
    const error = new Error("Generated directory root must not be a symlink");
    error.reasonCode = reasonCode;
    throw error;
  }
  if (!stat.isDirectory()) return false;
  const real = fs.realpathSync(absolute);
  if (!isInside(real, worktreeReal)) {
    const error = new Error("Generated directory resolves outside the worktree");
    error.reasonCode = reasonCode;
    throw error;
  }
  return true;
}
