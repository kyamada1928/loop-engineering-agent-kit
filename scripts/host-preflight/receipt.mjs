import crypto from "node:crypto";

export const HOST_PREFLIGHT_SCHEMA = "m1b-host-preflight-v1";
export const HOST_RECEIPT_MAX_AGE_MS = 300_000;
export const REQUIRED_HOST_CHECKS = Object.freeze({
  github_dns: "PASS",
  api_dns: "PASS",
  github_api: "PASS",
  github_auth: "PASS",
  git_transport: "PASS",
  old_repo: "EXISTS",
  target_repo: "ABSENT",
  admin: "PASS",
  product_main: "PASS",
  development_main: "PASS",
  openclaw_rpc: "PASS",
  product_supervisor: "KNOWN",
});

const VALID_GATEWAY_STATES = Object.freeze(["RUNNING", "STOPPED_EXPECTED"]);

function launchdPid(output, label) {
  const row = String(output ?? "").split("\n").find((line) => line.trim().split(/\s+/).at(-1) === label);
  return row ? row.trim().split(/\s+/)[0] : null;
}

function recordedCommand(payload, name) {
  return payload.source_commands.find((entry) => entry.command === name) ?? null;
}

function commandMatches(entry, { status, stdoutEmpty, stderrEmpty } = {}) {
  return Boolean(entry && entry.spawned === true && entry.completed === true && Number.isInteger(entry.exit_status) && entry.exit_status === (status ?? entry.exit_status) && entry.expected_exit_status === entry.exit_status && (stdoutEmpty === undefined || entry.stdout_empty === stdoutEmpty) && (stderrEmpty === undefined || entry.stderr_empty === stderrEmpty));
}

/** Retain probe outcome metadata without retaining stdout/stderr content. */
export function summarizeSourceCommand(entry) {
  return {
    command: entry.command ?? entry.name,
    spawned: entry.spawned,
    completed: entry.completed,
    exit_status: entry.exit_status,
    expected_exit_status: entry.expected_exit_status ?? 0,
    ...(entry.expected_nonzero_reason ? { expected_nonzero_reason: entry.expected_nonzero_reason } : {}),
    ...(entry.stdout_empty !== undefined || typeof entry.stdout === "string" ? { stdout_empty: entry.stdout_empty ?? !entry.stdout.trim() } : {}),
    ...(entry.stderr_empty !== undefined || typeof entry.stderr === "string" ? { stderr_empty: entry.stderr_empty ?? !entry.stderr.trim() } : {}),
    ...(entry.notApplicable || entry.not_applicable ? { not_applicable: true } : {}),
    ...(entry.observed_gateway_launchd_pid ? { observed_gateway_launchd_pid: entry.observed_gateway_launchd_pid } : {}),
    ...(entry.observed_product_supervisor_launchd_pid ? { observed_product_supervisor_launchd_pid: entry.observed_product_supervisor_launchd_pid } : {}),
  };
}

/** Require affirmative host evidence for both runtime stop and listener/process absence. */
export function assessQuiescedRuntime(evidence) {
  const launchctlSucceeded = evidence?.launchctlSpawned === true && evidence.launchctlCompleted === true && evidence.launchctlExitStatus === 0;
  const gatewayLaunchdPid = launchdPid(evidence?.launchctlOutput, "ai.openclaw.gateway") ?? (launchctlSucceeded ? "-" : null);
  const supervisorLaunchdPid = launchdPid(evidence?.launchctlOutput, "com.koki.idea-foundry.production-v1-supervisor") ?? (launchctlSucceeded ? "-" : null);
  const priorGatewayPidAbsent = evidence?.priorGatewayProcess?.spawned === true && evidence.priorGatewayProcess.completed === true && evidence.priorGatewayProcess.exit_status === 1 && evidence.priorGatewayProcess.expected_exit_status === 1 && !String(evidence.priorGatewayProcess.stdout ?? "").trim() && !String(evidence.priorGatewayProcess.stderr ?? "").trim();
  const priorSupervisorPidAbsent = evidence?.priorSupervisorProcess?.notApplicable === true || (evidence?.priorSupervisorProcess?.spawned === true && evidence.priorSupervisorProcess.completed === true && evidence.priorSupervisorProcess.exit_status === 1 && evidence.priorSupervisorProcess.expected_exit_status === 1 && !String(evidence.priorSupervisorProcess.stdout ?? "").trim() && !String(evidence.priorSupervisorProcess.stderr ?? "").trim());
  const noGatewayListener = evidence?.listenerProbe?.spawned === true && evidence.listenerProbe.completed === true && evidence.listenerProbe.exit_status === 1 && evidence.listenerProbe.expected_exit_status === 1 && !String(evidence.listenerProbe.stdout ?? "").trim() && !String(evidence.listenerProbe.stderr ?? "").trim();
  const pass = launchctlSucceeded && gatewayLaunchdPid === "-" && supervisorLaunchdPid === "-" && noGatewayListener && priorGatewayPidAbsent && priorSupervisorPidAbsent;
  return {
    pass,
    gatewayLaunchdPid,
    supervisorLaunchdPid,
    noGatewayListener,
    priorGatewayPidAbsent,
    priorSupervisorPidAbsent,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function assessHostChecks(checks, sandbox = { observation: "NOT_RECORDED" }) {
  const passed = Object.entries(REQUIRED_HOST_CHECKS).every(([name, expected]) => checks?.[name] === expected);
  return {
    overall: passed ? "PASS" : "BLOCK",
    diagnostics: { sandbox: sandbox?.observation ?? "NOT_RECORDED" },
  };
}

export function createSignedReceipt({ payload, key }) {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new Error("Host receipt key must be at least 32 bytes");
  const signature = crypto.createHmac("sha256", key).update(stableJson(payload)).digest("hex");
  return { payload, attestation: { algorithm: "HMAC-SHA256", signature } };
}

export function verifySignedReceipt({ receipt, key, expectedHost, now = new Date(), maxAgeMs = HOST_RECEIPT_MAX_AGE_MS }) {
  if (!receipt || typeof receipt !== "object" || !receipt.payload || typeof receipt.payload !== "object") throw new Error("receipt required");
  const { payload, attestation } = receipt;
  if (payload.schema !== HOST_PREFLIGHT_SCHEMA || !payload.observed_at || !payload.host || !payload.checks || !payload.runtime || !VALID_GATEWAY_STATES.includes(payload.runtime.gateway_state) || !["RUNNING", "NOT_RUNNING"].includes(payload.runtime.product_supervisor_state) || !Array.isArray(payload.source_commands) || payload.source_commands.length === 0 || payload.source_commands.some((entry) => typeof entry.command !== "string" || entry.spawned !== true || entry.completed !== true || !Number.isInteger(entry.exit_status) || !Number.isInteger(entry.expected_exit_status) || entry.exit_status !== entry.expected_exit_status || (entry.exit_status !== 0 && (typeof entry.expected_nonzero_reason !== "string" || !entry.expected_nonzero_reason.trim()))) || !Array.isArray(payload.source_scripts) || payload.source_scripts.length === 0 || payload.source_scripts.some((entry) => typeof entry.path !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256 ?? ""))) throw new Error("receipt required fields missing or source command outcome unexpected");
  if (payload.host !== expectedHost) throw new Error("receipt host mismatch");
  if (attestation?.algorithm !== "HMAC-SHA256" || typeof attestation.signature !== "string") throw new Error("receipt signature missing");
  const expected = crypto.createHmac("sha256", key).update(stableJson(payload)).digest();
  let actual;
  try { actual = Buffer.from(attestation.signature, "hex"); } catch { throw new Error("receipt signature invalid"); }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw new Error("receipt signature invalid");
  if (payload.overall !== "PASS" || assessHostChecks(payload.checks, payload.diagnostics?.sandbox).overall !== "PASS") throw new Error("receipt required host checks did not pass");
  const observedAt = Date.parse(payload.observed_at);
  if (!Number.isFinite(observedAt) || observedAt > now.getTime() || now.getTime() - observedAt > maxAgeMs) throw new Error("receipt is stale or has invalid timestamp");
  const rpcObservedAt = Date.parse(payload.runtime.openclaw_rpc_observed_at ?? "");
  if (!Number.isFinite(rpcObservedAt) || rpcObservedAt > now.getTime() || now.getTime() - rpcObservedAt > maxAgeMs || rpcObservedAt > observedAt) throw new Error("receipt authenticated RPC evidence is stale or invalid");
  if (payload.runtime.product_supervisor_state === "RUNNING" && !Number.isInteger(payload.runtime.product_supervisor_pid)) throw new Error("receipt Product supervisor PID invalid");
  if (payload.runtime.product_supervisor_state === "NOT_RUNNING" && payload.runtime.product_supervisor_pid !== null) throw new Error("receipt Product supervisor stopped-state binding invalid");
  const launchctl = recordedCommand(payload, "launchctl list Product supervisor");
  if (payload.runtime.gateway_state === "RUNNING") {
    const rpc = recordedCommand(payload, "openclaw gateway status --require-rpc --json");
    const supervisorPid = payload.runtime.product_supervisor_state === "RUNNING" ? String(payload.runtime.product_supervisor_pid) : "-";
    if (!Number.isInteger(payload.runtime.openclaw_pid) || payload.runtime.gateway_launchd_pid !== String(payload.runtime.openclaw_pid) || payload.runtime.openclaw_listener_pids?.length !== 1 || payload.runtime.openclaw_listener_pids[0] !== payload.runtime.openclaw_pid || !commandMatches(launchctl) || launchctl.observed_gateway_launchd_pid !== String(payload.runtime.openclaw_pid) || launchctl.observed_product_supervisor_launchd_pid !== supervisorPid || !commandMatches(rpc, { status: 0 })) throw new Error("receipt OpenClaw or Product supervisor runtime evidence invalid");
  }
  if (payload.runtime.gateway_state === "STOPPED_EXPECTED") {
    const listener = recordedCommand(payload, "lsof OpenClaw listener absent");
    const priorGateway = recordedCommand(payload, "ps prior OpenClaw PID absent");
    const priorSupervisor = recordedCommand(payload, "ps prior Product supervisor PID absent") ?? recordedCommand(payload, "no prior Product supervisor PID");
    const priorRpc = recordedCommand(payload, "verified pre-quiescence authenticated RPC receipt");
    const quiescence = payload.runtime.quiescence_evidence;
    if (!/^[0-9a-f]{64}$/i.test(payload.runtime.prior_rpc_receipt_sha256 ?? "") || payload.runtime.gateway_launchd_pid !== "-" || payload.runtime.product_supervisor_state !== "NOT_RUNNING" || quiescence?.affirmative !== true || quiescence?.gatewayLaunchdPid !== "-" || quiescence?.supervisorLaunchdPid !== "-" || quiescence?.noGatewayListener !== true || quiescence?.priorGatewayPidAbsent !== true || quiescence?.priorSupervisorPidAbsent !== true || !commandMatches(launchctl, { status: 0 }) || launchctl.observed_gateway_launchd_pid !== "-" || launchctl.observed_product_supervisor_launchd_pid !== "-" || !commandMatches(listener, { status: 1, stdoutEmpty: true, stderrEmpty: true }) || !commandMatches(priorGateway, { status: 1, stdoutEmpty: true, stderrEmpty: true }) || !(priorSupervisor?.not_applicable === true ? commandMatches(priorSupervisor, { status: 0 }) : commandMatches(priorSupervisor, { status: 1, stdoutEmpty: true, stderrEmpty: true })) || !commandMatches(priorRpc, { status: 0 })) throw new Error("receipt quiescence evidence or RPC binding missing");
  }
  return payload;
}
