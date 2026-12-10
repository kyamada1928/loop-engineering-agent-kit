import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  CASE_INSENSITIVE_PROTECTED_PATHS,
  HARD_CODED_PROTECTED_PATHS,
  SECRET_LIKE_FILE_PATTERNS,
} from "./constants.mjs";

/**
 * Normalize a change entry path to a repository-relative POSIX path.
 * Absolute paths, traversal, and `.`/empty segments are rejected rather than repaired.
 * @param {unknown} value
 */
export function normalizeRepoRelativePath(value) {
  if (typeof value !== "string" || value.length === 0) throw new Error("Change path must be a non-empty string");
  if (value.includes("\u0000")) throw new Error("Change path must not contain NUL");
  const posix = value.split(path.sep).join("/");
  if (posix.startsWith("/") || /^[A-Za-z]:[/\\]/.test(value)) throw new Error("Change path must be repository-relative");
  const normalized = path.posix.normalize(posix).replace(/\/+$/, "");
  if (normalized === ".." || normalized.startsWith("../")) throw new Error("Change path escaped the repository");
  if (normalized === "" || normalized === ".") throw new Error("Change path must be a non-empty string");
  return normalized;
}

/**
 * Translate a restricted glob (`**`, `*`, `?`) into an anchored regular expression.
 * `*` and `?` never cross a path separator; a globstar segment matches zero or more segments.
 * @param {string} pattern
 * @param {boolean} caseInsensitive
 */
function globToRegExp(pattern, caseInsensitive) {
  let source = "^";
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index];
    if (character === "*") {
      let end = index;
      while (pattern[end] === "*") end += 1;
      const isGlobstar = end - index > 1;
      if (isGlobstar) {
        if (pattern[end] === "/") {
          source += "(?:[^/]+/)*";
          index = end + 1;
          continue;
        }
        source += "[\\s\\S]*";
        index = end;
        continue;
      }
      source += "[^/]*";
      index += 1;
      continue;
    }
    if (character === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }
    source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }
  source += "$";
  return new RegExp(source, caseInsensitive ? "i" : "");
}

const compiled = new Map();

/**
 * @param {string} pattern
 * @param {boolean} caseInsensitive
 */
function matcher(pattern, caseInsensitive) {
  const key = `${caseInsensitive ? "i" : "s"}:${pattern}`;
  let regexp = compiled.get(key);
  if (!regexp) {
    regexp = globToRegExp(pattern, caseInsensitive);
    compiled.set(key, regexp);
  }
  return regexp;
}

/**
 * @param {string} relPath
 * @param {string} pattern
 * @param {{ caseInsensitive?: boolean }} [options]
 */
export function matchesGlob(relPath, pattern, options = {}) {
  return matcher(pattern, options.caseInsensitive === true).test(relPath);
}

/**
 * Match one repository-relative path against one protected pattern.
 * Patterns on the case-insensitive hard-coded list match regardless of case.
 * @param {string} relPath
 * @param {string} pattern
 */
export function matchesProtectedPattern(relPath, pattern) {
  return matchesGlob(normalizeRepoRelativePath(relPath), pattern, {
    caseInsensitive: CASE_INSENSITIVE_PROTECTED_PATHS.includes(pattern),
  });
}

/**
 * @param {readonly string[]} relPaths
 * @param {readonly string[]} patterns
 * @returns {string[]}
 */
export function findProtectedPathViolations(relPaths, patterns) {
  if (!Array.isArray(relPaths)) throw new Error("Change paths must be an array");
  if (!Array.isArray(patterns)) throw new Error("protectedPaths must be a list");
  return relPaths.filter((relPath) => patterns.some((pattern) => matchesProtectedPattern(relPath, pattern)));
}

/**
 * Return the first matching protected pattern, or null.
 * The hard-coded denylist always wins and cannot be disabled by project config.
 * @param {string} relPath
 * @param {readonly string[]} [projectPatterns]
 */
export function matchProtectedPattern(relPath, projectPatterns = []) {
  for (const pattern of [...HARD_CODED_PROTECTED_PATHS, ...assertProjectPatterns(projectPatterns)]) {
    if (matchesProtectedPattern(relPath, pattern)) return pattern;
  }
  return null;
}

/**
 * @param {string} relPath
 * @param {readonly string[]} [projectPatterns]
 */
export function isProtectedPath(relPath, projectPatterns = []) {
  return matchProtectedPattern(relPath, projectPatterns) !== null;
}

/**
 * Filenames that must never be introduced by an automated run, beyond the
 * protected denylist (which already covers .env / *.pem / *token* / *secret*).
 * @param {string} relPath
 */
export function isSecretLikeFile(relPath) {
  const normalized = normalizeRepoRelativePath(relPath);
  return SECRET_LIKE_FILE_PATTERNS.some((pattern) => matchesGlob(normalized, pattern, { caseInsensitive: true }));
}

/**
 * @param {readonly string[]} relPaths
 * @returns {string[]}
 */
export function findSecretLikeAdditions(relPaths) {
  if (!Array.isArray(relPaths)) throw new Error("Change paths must be an array");
  return relPaths.filter((relPath) => isSecretLikeFile(relPath)).sort();
}

/**
 * @param {unknown} patterns
 * @returns {string[]}
 */
function assertProjectPatterns(patterns) {
  if (patterns === undefined || patterns === null) return [];
  if (!Array.isArray(patterns)) throw new Error("protectedPaths must be a list");
  return patterns.map((pattern) => {
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new Error("protectedPaths entries must be non-empty strings");
    }
    if (pattern.includes("\u0000")) throw new Error("protectedPaths entries must not contain NUL");
    const normalized = pattern.split(path.sep).join("/").replace(/^\.\//, "");
    if (normalized.startsWith("/")) throw new Error("protectedPaths entries must be relative");
    return normalized;
  });
}

/**
 * Parse `protectedPaths` out of `.agent-kit.yml` text.
 * Supports `permissions.protectedPaths` (canonical) and a top-level `protectedPaths`.
 * A malformed config is an error, never an empty list, so a broken file cannot
 * silently widen what the runner may write.
 * @param {string} text
 * @returns {string[]}
 */
export function parseProtectedPathsFromYaml(text) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch {
    throw invalidConfig(".agent-kit.yml is not valid YAML");
  }
  if (parsed === null || parsed === undefined) return [];
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidConfig(".agent-kit.yml must be a mapping");
  }
  const permissions = /** @type {{ permissions?: unknown }} */ (parsed).permissions;
  let scoped;
  if (permissions !== undefined && permissions !== null) {
    if (typeof permissions !== "object" || Array.isArray(permissions)) {
      throw invalidConfig(".agent-kit.yml permissions must be a mapping");
    }
    scoped = /** @type {{ protectedPaths?: unknown }} */ (permissions).protectedPaths;
  }
  const raw = scoped ?? /** @type {{ protectedPaths?: unknown }} */ (parsed).protectedPaths;
  try {
    return assertProjectPatterns(raw);
  } catch (error) {
    throw invalidConfig(error instanceof Error ? error.message : String(error));
  }
}

/**
 * @param {string} message
 */
function invalidConfig(message) {
  const error = new Error(message);
  error.reasonCode = "protected-path-config-invalid";
  return error;
}

/**
 * Read trusted project protected paths from the worktree `.agent-kit.yml`.
 * @param {string} worktreePath
 * @returns {string[]}
 */
export function loadProjectProtectedPaths(worktreePath) {
  const file = path.join(worktreePath, ".agent-kit.yml");
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") return [];
    throw error;
  }
  if (stat.isSymbolicLink()) throw invalidConfig(".agent-kit.yml must not be a symlink");
  if (!stat.isFile()) throw invalidConfig(".agent-kit.yml must be a regular file");
  return parseProtectedPathsFromYaml(fs.readFileSync(file, "utf8"));
}

/**
 * Full protected pattern list for a worktree: hard-coded denylist first, then
 * project additions. Project config can only add.
 * @param {string} worktreePath
 * @returns {string[]}
 */
export function resolveProtectedPaths(worktreePath) {
  return [...HARD_CODED_PROTECTED_PATHS, ...loadProjectProtectedPaths(worktreePath)];
}
