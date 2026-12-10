import fs from "node:fs";
import path from "node:path";
import { resolveSafePathBases } from "./constants.mjs";

/**
 * @param {string} name
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveCommandAbsolute(name, env) {
  const pathEnv = env.PATH ?? "";
  const parts = pathEnv.split(path.delimiter).filter(Boolean);
  for (const part of parts) {
    const candidate = path.join(part, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return path.resolve(candidate);
    } catch {
      // continue search
    }
  }
  throw new Error(`Required command not found on PATH: ${name}`);
}

/**
 * @param {{ home: string, commandPaths: Record<string, string> }} options
 */
export function buildFixedSafePath({ home, commandPaths }) {
  const parents = Object.values(commandPaths).map((commandPath) => path.dirname(path.resolve(commandPath)));
  const bases = resolveSafePathBases(home);
  const unique = new Set([...parents, ...bases].map((entry) => path.resolve(entry)));
  return [...unique].join(path.delimiter);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function requireCommands(env = process.env) {
  const names = ["node", "git", "gh", "codex"];
  /** @type {Record<string, string>} */
  const resolved = {};
  for (const name of names) {
    resolved[name] = resolveCommandAbsolute(name, env);
  }
  return {
    node: resolved.node,
    git: resolved.git,
    gh: resolved.gh,
    codex: resolved.codex,
  };
}
