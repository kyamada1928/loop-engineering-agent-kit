import fs from "node:fs";
import path from "node:path";
import {
  CONFIG_FIELDS,
  CONFIG_FILE_MODE,
  FIXED_REPO_KEY,
  SCHEMA_VERSION,
} from "./constants.mjs";

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
export function assertAbsolutePath(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (!path.isAbsolute(value)) {
    throw new Error(`${label} must be absolute`);
  }
  return value;
}

/**
 * @param {string} filePath
 * @param {string} [label]
 */
export function assertRegularFileNotSymlink(filePath, label = "Config file") {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} does not exist`);
  }
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
}

/**
 * Runtime config permission policy:
 * - regular file, not a symlink
 * - owner UID must equal the current process UID (when getuid is available)
 * - mode must be exactly 0600 (owner read/write only; no group/world bits)
 *
 * @param {string} filePath
 * @param {string} [label]
 */
export function assertConfigFilePermissions(filePath, label = "Config file") {
  assertRegularFileNotSymlink(filePath, label);
  const stat = fs.statSync(filePath);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`${label} owner UID must match the current user`);
  }
  const mode = stat.mode & 0o777;
  if (mode !== CONFIG_FILE_MODE) {
    throw new Error(`${label} mode must be 0600`);
  }
}

/**
 * @deprecated Prefer assertConfigFilePermissions for runtime config files.
 * @param {string} filePath
 */
export function assertOwnerOnlyFile(filePath) {
  assertConfigFilePermissions(filePath, "Config file");
}

/**
 * @param {string} dirPath
 * @param {string} label
 */
export function assertDirectoryNotSymlink(dirPath, label) {
  if (!fs.existsSync(dirPath)) return;
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be a directory`);
  }
}

/**
 * Reject symlink immediate parent when validating a path.
 * Only the immediate parent is checked to avoid false positives on OS path aliases.
 * @param {string} filePath
 * @param {string} label
 */
export function assertImmediateParentNotSymlink(filePath, label) {
  const parent = path.dirname(filePath);
  if (parent === filePath) return;
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) {
    throw new Error(`${label} parent must not be a symlink`);
  }
}

/**
 * @param {unknown} raw
 */
function parseConfigObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Config must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_FIELDS.includes(key)) {
      throw new Error(`Unknown config field: ${key}`);
    }
  }
  for (const field of CONFIG_FIELDS) {
    if (!Object.hasOwn(raw, field)) {
      throw new Error(`Missing config field: ${field}`);
    }
  }
  return raw;
}

/**
 * @param {string} configPath
 */
export function loadAndValidateConfig(configPath) {
  assertAbsolutePath(configPath, "Config path");
  assertImmediateParentNotSymlink(configPath, "Config file");
  assertConfigFilePermissions(configPath, "Config file");

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Config file is invalid JSON");
  }

  const config = parseConfigObject(parsed);
  if (config.schemaVersion !== SCHEMA_VERSION) {
    throw new Error("Config schemaVersion must be 1");
  }
  if (config.repoKey !== FIXED_REPO_KEY) {
    throw new Error("Config repoKey must be bookshelf");
  }

  const repoMapFile = assertAbsolutePath(config.repoMapFile, "repoMapFile");
  assertImmediateParentNotSymlink(repoMapFile, "repoMapFile");
  assertRegularFileNotSymlink(repoMapFile, "repoMapFile");

  if (!Array.isArray(config.allowedRepos) || config.allowedRepos.length === 0) {
    throw new Error("allowedRepos must be a non-empty array");
  }
  const allowedRepos = config.allowedRepos.map((entry, index) => {
    const label = `allowedRepos[${index}]`;
    const absolute = assertAbsolutePath(entry, label);
    assertImmediateParentNotSymlink(absolute, label);
    return absolute;
  });

  const worktreeRoot = assertAbsolutePath(config.worktreeRoot, "worktreeRoot");
  assertImmediateParentNotSymlink(worktreeRoot, "worktreeRoot");

  const stateRoot = assertAbsolutePath(config.stateRoot, "stateRoot");
  assertImmediateParentNotSymlink(stateRoot, "stateRoot");

  return {
    schemaVersion: SCHEMA_VERSION,
    repoKey: FIXED_REPO_KEY,
    repoMapFile,
    allowedRepos,
    worktreeRoot,
    stateRoot,
  };
}

/**
 * @param {NodeJS.ProcessEnv} env
 */
export function buildConfigFromEnv(env) {
  const repoMapFile = env.AGENT_KIT_OPENCLAW_REPO_MAP_FILE;
  const allowedReposText = env.AGENT_KIT_ALLOWED_REPOS;
  const worktreeRoot = env.AGENT_KIT_WORKTREE_ROOT;
  const stateRoot = env.AGENT_KIT_STATE_ROOT;

  if (!repoMapFile) throw new Error("AGENT_KIT_OPENCLAW_REPO_MAP_FILE is required");
  if (!allowedReposText) throw new Error("AGENT_KIT_ALLOWED_REPOS is required");
  if (!worktreeRoot) throw new Error("AGENT_KIT_WORKTREE_ROOT is required");
  if (!stateRoot) throw new Error("AGENT_KIT_STATE_ROOT is required");

  const allowedRepos = allowedReposText
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (allowedRepos.length === 0) {
    throw new Error("AGENT_KIT_ALLOWED_REPOS must contain at least one path");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    repoKey: FIXED_REPO_KEY,
    repoMapFile: assertAbsolutePath(repoMapFile, "AGENT_KIT_OPENCLAW_REPO_MAP_FILE"),
    allowedRepos: allowedRepos.map((entry, index) =>
      assertAbsolutePath(entry, `AGENT_KIT_ALLOWED_REPOS[${index}]`),
    ),
    worktreeRoot: assertAbsolutePath(worktreeRoot, "AGENT_KIT_WORKTREE_ROOT"),
    stateRoot: assertAbsolutePath(stateRoot, "AGENT_KIT_STATE_ROOT"),
  };
}

/**
 * @param {string} targetPath
 * @param {string} contents
 * @param {{ label: string, finalMode: number, allowGroupWorldRead?: boolean }} options
 * @returns {{ action: "unchanged" | "write", contents?: string, finalMode?: number }}
 */
export function planAtomicFileWrite(targetPath, contents, options) {
  assertAbsolutePath(targetPath, options.label);
  assertImmediateParentNotSymlink(targetPath, options.label);

  if (fs.existsSync(targetPath)) {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink ${options.label}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to overwrite non-file ${options.label}`);
    }
    const mode = stat.mode & 0o777;
    if ((mode & 0o022) !== 0) {
      throw new Error(`Existing ${options.label} must not be group or world writable`);
    }
    if (!options.allowGroupWorldRead && mode !== options.finalMode) {
      throw new Error(`Existing ${options.label} mode must be ${options.finalMode.toString(8).padStart(3, "0")}`);
    }
    const existing = fs.readFileSync(targetPath, "utf8");
    if (existing === contents) return { action: "unchanged" };
    throw new Error(`Refusing to overwrite existing ${options.label} with different contents`);
  }

  return { action: "write", contents, finalMode: options.finalMode };
}

/**
 * Write owner-only temp file then rename. Does not roll back other files.
 * @param {string} targetPath
 * @param {string} contents
 * @param {number} finalMode
 * @param {string} tempPrefix
 */
export function commitAtomicFileWrite(targetPath, contents, finalMode, tempPrefix) {
  const parent = path.dirname(targetPath);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertDirectoryNotSymlink(parent, "Target parent directory");
  const temp = path.join(parent, `.${tempPrefix}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, contents, { mode: 0o600, encoding: "utf8" });
    const tempMode = fs.statSync(temp).mode & 0o777;
    if ((tempMode & 0o022) !== 0) {
      throw new Error("Temporary file must not be group or world writable");
    }
    fs.renameSync(temp, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // Best effort temp cleanup only.
    }
    throw error;
  }
  const mode = fs.statSync(targetPath).mode & 0o777;
  if (mode !== finalMode) {
    fs.chmodSync(targetPath, finalMode);
  }
  const after = fs.statSync(targetPath).mode & 0o777;
  if ((after & 0o022) !== 0) {
    throw new Error("Final file must not be group or world writable");
  }
  if (finalMode === CONFIG_FILE_MODE && after !== CONFIG_FILE_MODE) {
    throw new Error("Final config mode must be 0600");
  }
}

/**
 * @param {string} configPath
 * @param {ReturnType<typeof buildConfigFromEnv>} config
 * @param {{ dryRun?: boolean }} [options]
 * @returns {"unchanged" | "written" | "would-write"}
 */
export function writeConfigAtomic(configPath, config, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const plan = planAtomicFileWrite(configPath, serialized, {
    label: "config file",
    finalMode: CONFIG_FILE_MODE,
  });
  if (plan.action === "unchanged") return "unchanged";
  if (dryRun) return "would-write";
  commitAtomicFileWrite(configPath, serialized, CONFIG_FILE_MODE, "bookshelf-scanner");
  return "written";
}

/**
 * Ensure installer-time directories exist with owner-only permissions.
 * @param {string} dirPath
 * @param {string} label
 */
export function ensureDirectoryRoot(dirPath, label) {
  assertAbsolutePath(dirPath, label);
  const parent = path.dirname(dirPath);
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) {
    throw new Error(`${label} parent must not be a symlink`);
  }
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  assertDirectoryNotSymlink(dirPath, label);
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort on restrictive filesystems.
  }
}

/**
 * @param {string} filePath
 * @param {string} label
 */
export function assertExistingRegularFile(filePath, label) {
  assertAbsolutePath(filePath, label);
  assertImmediateParentNotSymlink(filePath, label);
  assertRegularFileNotSymlink(filePath, label);
}

/**
 * @param {string} dirPath
 * @param {string} label
 */
export function assertExistingDirectory(dirPath, label) {
  assertAbsolutePath(dirPath, label);
  assertImmediateParentNotSymlink(dirPath, label);
  if (!fs.existsSync(dirPath)) {
    throw new Error(`${label} does not exist`);
  }
  assertDirectoryNotSymlink(dirPath, label);
}
