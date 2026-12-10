import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FLEET_ROOT = "/Users/example/workplaces";

export function resolveFleetRoot(env = process.env) {
  const configured = env.AGENT_KIT_FLEET_ROOT || FLEET_ROOT;
  if (configured !== FLEET_ROOT) throw new Error("Unsupported Fleet root configuration");
  return configured;
}

export function resolveSelfPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function resolveManagedWorktreeRoot(env = process.env) {
  const configured = env.AGENT_KIT_WORKTREE_ROOT;
  if (!configured) return null;
  if (!path.isAbsolute(configured)) return null;
  return configured;
}

export function realpathIfExists(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}
