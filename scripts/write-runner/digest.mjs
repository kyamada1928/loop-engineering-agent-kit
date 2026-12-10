import { createHash } from "node:crypto";

/** Fixed serialization field order. Changing it changes every digest. */
/** @type {readonly string[]} */
export const DIGEST_FIELD_ORDER = Object.freeze(["path", "changeType", "mode", "size", "contentSha256"]);

export const DELETED_CONTENT_MARKER = "DELETED";

/** @type {readonly string[]} */
export const CHANGE_TYPES = Object.freeze(["added", "modified", "deleted"]);

/**
 * @param {unknown} entry
 */
function assertEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("Change set entry must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (entry);
  if (typeof record.path !== "string" || record.path.length === 0) {
    throw new Error("Change set entry path is required");
  }
  if (typeof record.changeType !== "string" || !CHANGE_TYPES.includes(record.changeType)) {
    throw new Error("Change set entry changeType is invalid");
  }
  if (typeof record.mode !== "string" || !/^[0-7]{6}$/.test(record.mode)) {
    throw new Error("Change set entry mode must be a six-digit octal string");
  }
  if (typeof record.size !== "number" || !Number.isInteger(record.size) || record.size < 0) {
    throw new Error("Change set entry size must be a non-negative integer");
  }
  if (typeof record.contentSha256 !== "string" || record.contentSha256.length === 0) {
    throw new Error("Change set entry contentSha256 is required");
  }
  if (record.changeType === "deleted") {
    if (record.contentSha256 !== DELETED_CONTENT_MARKER) {
      throw new Error("Deleted entries must use the DELETED content marker");
    }
    if (record.size !== 0) throw new Error("Deleted entries must have size 0");
  } else if (!/^[0-9a-f]{64}$/.test(record.contentSha256)) {
    throw new Error("Change set entry contentSha256 must be a SHA-256 hex digest");
  }
  return {
    path: record.path,
    changeType: record.changeType,
    mode: record.mode,
    size: record.size,
    contentSha256: record.contentSha256,
  };
}

/**
 * @param {string} left
 * @param {string} right
 */
export function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/**
 * Canonical serialization: entries sorted by UTF-8 byte order of `path`, one
 * JSON object per line with a fixed field order, each line terminated by LF.
 * @param {readonly unknown[]} entries
 * @returns {string}
 */
export function serializeChangeSet(entries) {
  if (!Array.isArray(entries)) throw new Error("Change set must be an array");
  const normalized = entries.map((entry) => assertEntry(entry));
  const seen = new Set();
  for (const entry of normalized) {
    if (seen.has(entry.path)) throw new Error("Change set contains duplicate paths");
    seen.add(entry.path);
  }
  normalized.sort((left, right) => compareUtf8(left.path, right.path));
  let serialized = "";
  for (const entry of normalized) {
    const ordered = {};
    for (const field of DIGEST_FIELD_ORDER) ordered[field] = entry[field];
    serialized += `${JSON.stringify(ordered)}\n`;
  }
  return serialized;
}

/**
 * @param {readonly unknown[]} entries
 */
export function computeChangeSetDigest(entries) {
  return createHash("sha256").update(Buffer.from(serializeChangeSet(entries), "utf8")).digest("hex");
}
