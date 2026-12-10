import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STALE_MS = 15 * 60 * 1000;

export function lockPath(env = process.env) {
  const root = env.AGENT_KIT_LOCK_ROOT_FOR_TEST || path.join(os.tmpdir(), "koki-agent-kit");
  return path.join(root, "locks", "codex-global.lock");
}

export function readLockMetadata(lockDir) {
  return JSON.parse(fs.readFileSync(path.join(lockDir, "metadata.json"), "utf8"));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    return null;
  }
}

export function checkLockAvailable(env = process.env) {
  const dir = lockPath(env);
  if (!fs.existsSync(dir)) return { available: true, lockPath: dir };
  return { available: false, lockPath: dir, metadata: safeRead(dir) };
}

function safeRead(dir) {
  try {
    return readLockMetadata(dir);
  } catch {
    return null;
  }
}

export function recoverStaleLockIfAllowed(env, now = new Date()) {
  const dir = lockPath(env);
  if (!fs.existsSync(dir)) return false;
  let metadata;
  try {
    metadata = readLockMetadata(dir);
  } catch {
    throw new Error("Cannot recover stale lock: metadata is unreadable");
  }
  const alive = isPidAlive(metadata.pid);
  if (alive === true) throw new Error("Cannot recover stale lock: owner PID is still active");
  if (alive === null) throw new Error("Cannot recover stale lock: owner PID status is unclear");
  if (now.getTime() - new Date(metadata.startedAt).getTime() < STALE_MS) {
    throw new Error("Cannot recover stale lock: lock is younger than 15 minutes");
  }
  fs.rmSync(dir, { recursive: true, force: false });
  return true;
}

export function acquireGlobalLock(metadata, { env = process.env, recoverStale = false, now = new Date() } = {}) {
  const dir = lockPath(env);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const staleLockRecovered = recoverStale ? recoverStaleLockIfAllowed(env, now) : false;
  try {
    fs.mkdirSync(dir);
  } catch (error) {
    if (error && error.code === "EEXIST") {
      const existing = safeRead(dir);
      const lines = ["Codex is already running under the global agent-kit lock."];
      if (existing) {
        lines.push(`startedAt=${existing.startedAt}`);
        lines.push(`action=${existing.action}`);
        lines.push(`githubRepo=${existing.githubRepo}`);
        lines.push(`issueNumber=${existing.issueNumber}`);
        lines.push(`pid=${existing.pid}`);
      }
      throw new Error(lines.join("\n"));
    }
    throw error;
  }
  const owner = { schemaVersion: 1, pid: process.pid, startedAt: now.toISOString(), ...metadata };
  fs.writeFileSync(path.join(dir, "metadata.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
  return {
    path: dir,
    metadata: owner,
    staleLockRecovered,
    release() {
      try {
        const current = readLockMetadata(dir);
        if (current.pid !== owner.pid || current.startedAt !== owner.startedAt) return false;
        fs.rmSync(dir, { recursive: true, force: false });
        return true;
      } catch {
        return false;
      }
    },
  };
}
