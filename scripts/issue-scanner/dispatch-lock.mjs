import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LOCK_METADATA_FIELDS, LOCK_SCHEMA_VERSION, STALE_RUNNING_MS } from "./constants.mjs";
import { isPidAlive as defaultIsPidAlive } from "./pid.mjs";
import { locksDir } from "./state-root.mjs";

/**
 * @param {string} stateRoot
 */
export function scannerLockPath(stateRoot) {
  return path.join(locksDir(stateRoot), "scanner.lock");
}

/**
 * @param {unknown} metadata
 */
export function assertLockMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Dispatch lock metadata must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (metadata);
  for (const key of Object.keys(record)) {
    if (!LOCK_METADATA_FIELDS.includes(key)) throw new Error(`Unknown lock metadata field: ${key}`);
  }
  for (const key of LOCK_METADATA_FIELDS) {
    if (!Object.hasOwn(record, key)) throw new Error(`Missing lock metadata field: ${key}`);
  }
  if (record.schemaVersion !== LOCK_SCHEMA_VERSION) throw new Error("Lock metadata schemaVersion must be 1");
  if (typeof record.runId !== "string" || record.runId.length === 0) throw new Error("Lock runId is required");
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    throw new Error("Lock pid must be a positive integer");
  }
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    throw new Error("Lock createdAt must be an ISO timestamp");
  }
  if (record.state !== "held") throw new Error("Lock state must be held");
  return record;
}

/**
 * @param {string} stateRoot
 */
export function readDispatchLockMetadata(stateRoot) {
  const dir = scannerLockPath(stateRoot);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Dispatch lock path must not be a symlink");
  if (!fs.statSync(dir).isDirectory()) throw new Error("Dispatch lock path must be a directory");
  const raw = fs.readFileSync(path.join(dir, "metadata.json"), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Dispatch lock metadata is invalid JSON");
  }
  return assertLockMetadata(parsed);
}

/**
 * @param {string} stateRoot
 * @param {{
 *   now?: Date,
 *   isPidAlive?: typeof defaultIsPidAlive,
 * }} [options]
 * @returns {{ recovered: boolean, reason: string }}
 */
export function tryRecoverStaleDispatchLock(stateRoot, options = {}) {
  if (!dispatchLockPresent(stateRoot)) return { recovered: false, reason: "absent" };
  let metadata;
  try {
    metadata = readDispatchLockMetadata(stateRoot);
  } catch {
    return { recovered: false, reason: "unreadable" };
  }
  const isAlive = options.isPidAlive ?? defaultIsPidAlive;
  const alive = isAlive(metadata.pid);
  if (alive === true) return { recovered: false, reason: "pid-alive" };
  if (alive === null) return { recovered: false, reason: "pid-unclear" };
  const now = options.now ?? new Date();
  const created = Date.parse(metadata.createdAt);
  if (Number.isNaN(created) || now.getTime() - created < STALE_RUNNING_MS) {
    return { recovered: false, reason: "too-young" };
  }
  fs.rmSync(scannerLockPath(stateRoot), { recursive: true, force: false });
  return { recovered: true, reason: "recovered" };
}

/**
 * @param {{
 *   stateRoot: string,
 *   runId?: string,
 *   now?: Date,
 *   pid?: number,
 *   recoverStale?: boolean,
 *   isPidAlive?: typeof defaultIsPidAlive,
 * }} options
 */
export function acquireDispatchLock(options) {
  const dir = scannerLockPath(options.stateRoot);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  if (options.recoverStale === true) {
    const recovery = tryRecoverStaleDispatchLock(options.stateRoot, {
      now: options.now,
      isPidAlive: options.isPidAlive,
    });
    if (recovery.reason === "unreadable" || recovery.reason === "pid-unclear") {
      throw new Error("Scanner dispatch lock is already held");
    }
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "EEXIST") {
      throw new Error("Scanner dispatch lock is already held");
    }
    throw error;
  }
  if (fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error("Dispatch lock path must not be a symlink");
  }
  const now = options.now ?? new Date();
  const owner = {
    schemaVersion: LOCK_SCHEMA_VERSION,
    runId: options.runId ?? randomUUID(),
    pid: options.pid ?? process.pid,
    createdAt: now.toISOString(),
    state: "held",
  };
  assertLockMetadata(owner);
  fs.writeFileSync(path.join(dir, "metadata.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
  return {
    path: dir,
    metadata: owner,
    release() {
      try {
        const current = readDispatchLockMetadata(options.stateRoot);
        if (current.runId !== owner.runId || current.pid !== owner.pid || current.createdAt !== owner.createdAt) {
          return false;
        }
        fs.rmSync(dir, { recursive: true, force: false });
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * @param {string} stateRoot
 */
export function dispatchLockPresent(stateRoot) {
  const dir = scannerLockPath(stateRoot);
  try {
    return fs.existsSync(dir) && fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink();
  } catch {
    return false;
  }
}
