import fs from "node:fs";
import path from "node:path";
import {
  LOG_FIELDS,
  LOG_MAX_BYTES,
  LOG_MAX_GENERATIONS,
  LOG_RECORD_MAX_BYTES,
  SCHEMA_VERSION,
} from "./constants.mjs";

/**
 * @param {string} stateRoot
 */
export function scannerLogPath(stateRoot) {
  return path.join(stateRoot, "logs", "bookshelf-scanner.jsonl");
}

/**
 * @param {unknown} value
 */
function looksLikeAbsolutePath(value) {
  return typeof value === "string" && (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value));
}

/**
 * @param {Record<string, unknown>} record
 */
export function assertLogRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("Log record must be an object");
  }
  for (const key of Object.keys(record)) {
    if (!LOG_FIELDS.includes(key)) {
      throw new Error(`Unknown log field: ${key}`);
    }
  }
  for (const field of LOG_FIELDS) {
    if (!Object.hasOwn(record, field)) {
      throw new Error(`Missing log field: ${field}`);
    }
  }
  if (record.schemaVersion !== SCHEMA_VERSION) {
    throw new Error("Log schemaVersion must be 1");
  }
  for (const [key, value] of Object.entries(record)) {
    if (looksLikeAbsolutePath(value)) {
      throw new Error(`Log field must not contain an absolute path: ${key}`);
    }
    if (typeof value === "string" && /[\r\n]/.test(value)) {
      throw new Error(`Log field must not contain newlines: ${key}`);
    }
  }
}

/**
 * @param {string} logPath
 */
function assertWritableRegularLogFile(logPath) {
  if (!fs.existsSync(logPath)) return;
  const stat = fs.lstatSync(logPath);
  if (stat.isSymbolicLink()) {
    throw new Error("Log file must not be a symlink");
  }
  if (!stat.isFile()) {
    throw new Error("Log path must be a regular file");
  }
}

/**
 * @param {string} logPath
 * @param {number} nextLineBytes
 */
function rotateLogIfNeeded(logPath, nextLineBytes) {
  if (!fs.existsSync(logPath)) return;
  assertWritableRegularLogFile(logPath);
  const stat = fs.statSync(logPath);
  if (stat.size + nextLineBytes <= LOG_MAX_BYTES) return;

  const oldest = `${logPath}.${LOG_MAX_GENERATIONS}`;
  if (fs.existsSync(oldest)) {
    fs.unlinkSync(oldest);
  }
  for (let generation = LOG_MAX_GENERATIONS - 1; generation >= 1; generation -= 1) {
    const source = `${logPath}.${generation}`;
    const destination = `${logPath}.${generation + 1}`;
    if (fs.existsSync(source)) {
      const sourceStat = fs.lstatSync(source);
      if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        throw new Error("Rotated log generation must be a regular file");
      }
      fs.renameSync(source, destination);
    }
  }
  fs.renameSync(logPath, `${logPath}.1`);
}

/**
 * Serialize one safe JSONL record as a single line (no embedded newlines).
 * @param {Record<string, unknown>} record
 */
export function serializeLogRecord(record) {
  assertLogRecord(record);
  const payload = JSON.stringify(record);
  if (payload.includes("\n") || payload.includes("\r")) {
    throw new Error("Log record serialization must not contain newlines");
  }
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > LOG_RECORD_MAX_BYTES) {
    throw new Error("Log record exceeds maximum size");
  }
  return `${payload}\n`;
}

/**
 * Append exactly one JSONL record with a single write(2)-style append.
 * @param {{ stateRoot: string, record: Record<string, unknown> }} options
 */
export function appendSafeLogRecord({ stateRoot, record }) {
  const logsDir = path.join(stateRoot, "logs");
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(logsDir) && fs.lstatSync(logsDir).isSymbolicLink()) {
    throw new Error("Logs directory must not be a symlink");
  }

  const logPath = scannerLogPath(stateRoot);
  assertWritableRegularLogFile(logPath);

  const line = serializeLogRecord(record);
  rotateLogIfNeeded(logPath, Buffer.byteLength(line, "utf8"));
  // One append call per record so concurrent writers cannot interleave mid-record writes.
  fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
}
