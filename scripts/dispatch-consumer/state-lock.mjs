import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeProductRepoIdentity } from "../repository-identity/product-loop.mjs";

const LOCK_SCHEMA = 1;

function hostIdentity() { return os.hostname().replace(/\.local$/i, ""); }

function ownerIsLive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return null;
  }
}

function parseOwner(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) return null;
  const owner = JSON.parse(fs.readFileSync(file, "utf8"));
  if (owner.schema !== LOCK_SCHEMA || owner.host !== hostIdentity() || !Number.isInteger(owner.pid) || owner.pid < 1 || typeof owner.token !== "string" || !/^[a-f0-9]{64}$/.test(owner.token) || !Number.isFinite(Date.parse(owner.acquiredAt))) return null;
  return { owner, stat };
}

/** Publish a fully fsynced owner record atomically; a crash cannot leave an empty active lock. */
function createOwnedPath(file) {
  const token = crypto.randomBytes(32).toString("hex");
  const temp = `${file}.owner.${process.pid}.${token}`;
  const owner = { schema: LOCK_SCHEMA, host: hostIdentity(), pid: process.pid, token, acquiredAt: new Date().toISOString() };
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    fs.writeFileSync(fd, JSON.stringify(owner));
    fs.fsyncSync(fd);
    const tempStat = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temp, file);
    const published = fs.lstatSync(file);
    if (published.dev !== tempStat.dev || published.ino !== tempStat.ino) throw new Error("Published lock inode mismatch");
    return { token, stat: published };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
}

function sameOwner(current, expected) {
  return Boolean(current && current.owner.token === expected.owner.token && current.stat.dev === expected.stat.dev && current.stat.ino === expected.stat.ino);
}

/**
 * A dead recovery guard is reclaimed by atomically moving the observed inode aside. If an ABA
 * replacement is moved instead, restore that inode without overwriting any current guard.
 */
function reclaimDeadRecoveryGuard(file) {
  let observed;
  try { observed = parseOwner(file); } catch (error) { return error?.code === "ENOENT"; }
  if (!observed || ownerIsLive(observed.owner.pid) !== false) return false;
  const quarantine = `${file}.stale.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  try { fs.renameSync(file, quarantine); } catch (error) { return error?.code === "ENOENT"; }
  let moved;
  try { moved = parseOwner(quarantine); } catch { moved = null; }
  if (sameOwner(moved, observed) && ownerIsLive(moved.owner.pid) === false) {
    fs.unlinkSync(quarantine);
    return true;
  }
  try {
    fs.linkSync(quarantine, file);
    const restored = fs.lstatSync(file);
    if (restored.dev === moved?.stat.dev && restored.ino === moved?.stat.ino) fs.unlinkSync(quarantine);
  } catch {
    // Preserve the quarantined evidence if a replacement appeared; fail closed.
  }
  return false;
}

/** Reap only a well-formed same-host lock whose owner PID is authoritatively absent. */
function recoverDeadOwner(lockPath) {
  let observed;
  try { observed = parseOwner(lockPath); } catch (error) { return error?.code === "ENOENT"; }
  if (!observed || ownerIsLive(observed.owner.pid) !== false) return false;

  const recoveryPath = `${lockPath}.recovery`;
  try {
    const existingGuard = parseOwner(recoveryPath);
    if (existingGuard && ownerIsLive(existingGuard.owner.pid) === false) reclaimDeadRecoveryGuard(recoveryPath);
  } catch (error) { if (error?.code !== "ENOENT") return false; }

  let guard;
  try { guard = createOwnedPath(recoveryPath); } catch (error) { if (error?.code === "EEXIST") return false; throw error; }
  try {
    const current = parseOwner(lockPath);
    const currentGuard = parseOwner(recoveryPath);
    if (!sameOwner(current, observed) || ownerIsLive(current.owner.pid) !== false || !sameOwner(currentGuard, { owner: { token: guard.token }, stat: guard.stat })) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  } finally {
    try {
      const currentGuard = parseOwner(recoveryPath);
      if (sameOwner(currentGuard, { owner: { token: guard.token }, stat: guard.stat })) fs.unlinkSync(recoveryPath);
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
}

/** Shared, crash-recoverable exclusion for durable artifact consumers and reconciliation. */
export function acquireDurableArtifactLock(artifactPath) {
  const lockPath = `${artifactPath}.lifecycle.lock`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let created;
    try { created = createOwnedPath(lockPath); }
    catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (!recoverDeadOwner(lockPath)) return null;
      continue;
    }
    let released = false;
    return (movedArtifactPath = artifactPath) => {
      if (released) return;
      released = true;
      const currentLockPath = `${movedArtifactPath}.lifecycle.lock`;
      const current = parseOwner(currentLockPath);
      if (sameOwner(current, { owner: { token: created.token }, stat: created.stat })) fs.unlinkSync(currentLockPath);
    };
  }
  return null;
}

export const acquireDispatchStateLock = acquireDurableArtifactLock;

/** Serialize creation/discovery-sensitive work for one repository Issue. */
function canonicalLockNamespace(owner, repository) {
  try {
    const canonical = normalizeProductRepoIdentity(`${owner}/${repository}`).githubRepo;
    return canonical.replace("/", "--").toLowerCase();
  } catch {
    return `${owner}--${repository}`.toLowerCase();
  }
}

export function issueDispatchLockPath(stateRoot, owner, repository, issueNumber) {
  for (const part of [owner, repository]) {
    if (typeof part !== "string" || !/^[A-Za-z0-9_.-]+$/.test(part) || part.includes("..")) throw new Error("Invalid repository identity for dispatch lock");
  }
  if (!path.isAbsolute(stateRoot) || !Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("Invalid state root or Issue number for dispatch lock");
  const issueDir = path.join(stateRoot, "lifecycle-locks", "dispatch", canonicalLockNamespace(owner, repository), `issue-${issueNumber}`);
  const relative = path.relative(stateRoot, issueDir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Dispatch lock path escaped state root");
  return path.join(issueDir, ".issue-lifecycle");
}

export function acquireIssueDispatchLock(stateRoot, owner, repository, issueNumber) {
  const sentinel = issueDispatchLockPath(stateRoot, owner, repository, issueNumber);
  fs.mkdirSync(path.dirname(sentinel), { recursive: true, mode: 0o700 });
  return acquireDurableArtifactLock(sentinel);
}

export function issueWriteClaimLockPath(stateRoot, owner, repository, issueNumber) {
  for (const part of [owner, repository]) {
    if (typeof part !== "string" || !/^[A-Za-z0-9_.-]+$/.test(part) || part.includes("..")) throw new Error("Invalid repository identity for write-claim lock");
  }
  if (!path.isAbsolute(stateRoot) || !Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("Invalid state root or Issue number for write-claim lock");
  return path.join(stateRoot, "lifecycle-locks", "write-claims", canonicalLockNamespace(owner, repository), `issue-${issueNumber}`, ".issue-write-claim");
}

export function acquireIssueWriteClaimLock(stateRoot, owner, repository, issueNumber) {
  const sentinel = issueWriteClaimLockPath(stateRoot, owner, repository, issueNumber);
  fs.mkdirSync(path.dirname(sentinel), { recursive: true, mode: 0o700 });
  return acquireDurableArtifactLock(sentinel);
}
