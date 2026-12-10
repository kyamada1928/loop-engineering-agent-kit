import { spawn } from "node:child_process";
import os from "node:os";
import { CODEX_ARGS, CODEX_RETAINED_OUTPUT_MAX_BYTES, CODEX_TIMEOUT_MS } from "./constants.mjs";

/**
 * Resolve the codex binary. Test-only override is gated on NODE_ENV=test.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveCodexBinary(env = process.env) {
  if (env.NODE_ENV === "test" && env.AGENT_KIT_CODEX_BIN_FOR_TEST) {
    return env.AGENT_KIT_CODEX_BIN_FOR_TEST;
  }
  return "codex";
}

/**
 * @param {{ status: number | null, signal: NodeJS.Signals | null }} result
 */
function toExitCode(result) {
  if (typeof result.status === "number") return result.status;
  if (result.signal) return 128 + (os.constants.signals[result.signal] ?? 1);
  return 1;
}

/**
 * Count and drain output without exposing raw bytes or letting output volume
 * terminate Codex. The retained byte count is capped; excess output is discarded.
 * @param {NodeJS.ReadableStream | null} stream
 * @param {{ retainedBytes: number, truncated: boolean }} state
 */
function drainBounded(stream, state) {
  if (!stream) return state;
  stream.on("data", (chunk) => {
    const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
    const remaining = CODEX_RETAINED_OUTPUT_MAX_BYTES - state.retainedBytes;
    if (remaining > 0) state.retainedBytes += Math.min(size, remaining);
    if (size > remaining) state.truncated = true;
  });
  return state;
}

/**
 * Run Codex once in workspace-write mode with a fixed argv and the prompt on stdin.
 * stdout/stderr are continuously drained so output volume cannot terminate the
 * child. Raw output is never returned, logged, stored on the claim, or printed.
 * @param {{
 *   cwd: string,
 *   prompt: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 * }} options
 */
export function runWorkspaceWriteCodex(options) {
  if (typeof options.cwd !== "string" || options.cwd.length === 0) throw new Error("Codex cwd is required");
  if (typeof options.prompt !== "string" || options.prompt.length === 0) throw new Error("Codex prompt is required");
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? CODEX_TIMEOUT_MS;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolveCodexBinary(env), [...CODEX_ARGS], {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch {
      resolve({
        exitCode: null,
        signal: null,
        terminationKind: "spawn-failed",
        elapsedMs: Math.max(0, Date.now() - startedAt),
        timedOut: false,
        outputOverflow: false,
        outputTruncated: false,
        retainedOutputBytes: 0,
        spawnFailed: true,
      });
      return;
    }

    const output = { retainedBytes: 0, truncated: false };
    drainBounded(child.stdout, output);
    drainBounded(child.stderr, output);
    let settled = false;
    let timedOut = false;
    let spawnFailed = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.once("error", () => {
      spawnFailed = true;
    });

    child.once("close", (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const normalizedSignal = signal ?? null;
      const exitCode = spawnFailed ? null : toExitCode({ status, signal: normalizedSignal });
      const outputTruncated = output.truncated;
      const retainedOutputBytes = output.retainedBytes;
      const terminationKind = spawnFailed
        ? "spawn-failed"
        : timedOut
          ? "timeout"
          : normalizedSignal
            ? "signal"
            : exitCode === 0
              ? "exit-zero"
              : typeof exitCode === "number"
                ? "exit-nonzero"
                : "invalid-output";
      resolve({
        exitCode,
        signal: normalizedSignal,
        terminationKind,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        outputOverflow: false,
        outputTruncated,
        retainedOutputBytes,
        spawnFailed,
      });
    });

    child.stdin.end(options.prompt);
  });
}
