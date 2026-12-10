import fs from "node:fs";
import path from "node:path";
import { defaultWorkspaceWorktreeRoot } from "../workspace-janitor/janitor.mjs";

export const DEFAULT_FLEET_SCANNER_CONFIG_PATH = "/Users/example/.config/koki-agent-kit/fleet-scanner.json";
export const DEFAULT_FLEET_PRODUCTION_WORKTREE_ROOT = "/Users/example/.local/share/koki-agent-kit/worktrees";

function assertAbsoluteRoot(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  if (!path.isAbsolute(value)) throw new Error(`${name} must be absolute`);
  if (fs.existsSync(value) && fs.lstatSync(value).isSymbolicLink()) throw new Error(`${name} must not be a symlink`);
  const parent = fs.existsSync(value) ? value : path.dirname(value);
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw new Error(`${name} parent must not be a symlink`);
  return value;
}

function rootFromConfig(configPath) {
  if (!configPath) return null;
  if (!path.isAbsolute(configPath)) throw new Error("Fleet runtime config path must be absolute");
  if (!fs.existsSync(configPath)) return null;
  if (fs.lstatSync(configPath).isSymbolicLink()) throw new Error("Fleet runtime config path must not be a symlink");
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Fleet runtime config must be an object");
  if (parsed.schemaVersion !== 1) throw new Error("Fleet runtime config schemaVersion must be 1");
  return assertAbsoluteRoot(parsed.worktreeRoot, "Fleet runtime worktreeRoot");
}

export function resolveFleetProductionWorktreeRoot(options = {}) {
  const configPath = Object.hasOwn(options, "configPath") ? options.configPath : DEFAULT_FLEET_SCANNER_CONFIG_PATH;
  const configured = rootFromConfig(configPath);
  if (configured) return configured;
  const envRoot = options.env?.AGENT_KIT_WORKTREE_ROOT;
  if (envRoot) return assertAbsoluteRoot(envRoot, "AGENT_KIT_WORKTREE_ROOT");
  return assertAbsoluteRoot(options.defaultRoot ?? DEFAULT_FLEET_PRODUCTION_WORKTREE_ROOT, "default Fleet production worktree root");
}

export function resolveDeveloperWorktreeRoot(workplacesRoot = "/Users/example/workplaces") {
  return defaultWorkspaceWorktreeRoot(workplacesRoot);
}
