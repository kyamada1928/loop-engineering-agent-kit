import { describe, expect, it } from "vitest";
// @ts-expect-error scripts are ESM JavaScript; this test verifies runtime exports.
import { assessHostChecks, assessQuiescedRuntime, createSignedReceipt, verifySignedReceipt } from "../scripts/host-preflight/receipt.mjs";

const PASS_CHECKS = {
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
};
const RUNNING_RUNTIME = { gateway_state: "RUNNING", openclaw_pid: 123, gateway_launchd_pid: "123", openclaw_listener_pids: [123], openclaw_rpc_observed_at: "2026-10-04T00:00:00.000Z", prior_rpc_receipt_sha256: null, product_supervisor_state: "RUNNING", product_supervisor_pid: 456 };
const SUCCESS_COMMAND = { command: "gh api", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0 };
const RUNNING_COMMANDS = [
  SUCCESS_COMMAND,
  { command: "openclaw gateway status --require-rpc --json", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0 },
  { command: "launchctl list Product supervisor", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0, observed_gateway_launchd_pid: "123", observed_product_supervisor_launchd_pid: "456" },
];
const QUIESCED_COMMANDS = [
  { command: "launchctl list Product supervisor", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0, stdout_empty: false, stderr_empty: true, observed_gateway_launchd_pid: "-", observed_product_supervisor_launchd_pid: "-" },
  { command: "lsof OpenClaw listener absent", spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, expected_nonzero_reason: "No OpenClaw listener", stdout_empty: true, stderr_empty: true },
  { command: "ps prior OpenClaw PID absent", spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, expected_nonzero_reason: "PID no longer exists", stdout_empty: true, stderr_empty: true },
  { command: "no prior Product supervisor PID", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0, not_applicable: true },
  { command: "verified pre-quiescence authenticated RPC receipt", spawned: true, completed: true, exit_status: 0, expected_exit_status: 0 },
];

describe("M1-B host preflight receipt", () => {
  it("uses host checks as authority when sandbox observation is unavailable", () => {
    expect(assessHostChecks(PASS_CHECKS, { observation: "SANDBOX_OBSERVATION_UNAVAILABLE" })).toMatchObject({
      overall: "PASS",
      diagnostics: { sandbox: "SANDBOX_OBSERVATION_UNAVAILABLE" },
    });
  });

  it("blocks when a required host DNS check fails", () => {
    expect(assessHostChecks({ ...PASS_CHECKS, github_dns: "FAIL" }, { dns: "PASS" }).overall).toBe("BLOCK");
  });

  it("rejects an expired signed receipt", () => {
    const key = Buffer.alloc(32, 7);
    const receipt = createSignedReceipt({
      payload: { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "example-mac", checks: PASS_CHECKS, overall: "PASS", runtime: RUNNING_RUNTIME, source_commands: RUNNING_COMMANDS, source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] },
      key,
    });
    expect(() => verifySignedReceipt({ receipt, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:06:00.000Z"), maxAgeMs: 300_000 })).toThrow("stale");
  });

  it("rejects a receipt for another host", () => {
    const key = Buffer.alloc(32, 8);
    const receipt = createSignedReceipt({
      payload: { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "other-host", checks: PASS_CHECKS, overall: "PASS", runtime: RUNNING_RUNTIME, source_commands: RUNNING_COMMANDS, source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] },
      key,
    });
    expect(() => verifySignedReceipt({ receipt, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("host");
  });

  it("accepts a fresh post-quiescence receipt only when it binds a fresh pre-stop RPC receipt", () => {
    const key = Buffer.alloc(32, 10);
    const payload = {
      schema: "m1b-host-preflight-v1",
      observed_at: "2026-10-04T00:04:00.000Z",
      host: "example-mac",
      checks: PASS_CHECKS,
      overall: "PASS",
      runtime: { gateway_state: "STOPPED_EXPECTED", openclaw_pid: 123, gateway_launchd_pid: "-", openclaw_listener_pids: [], openclaw_rpc_observed_at: "2026-10-04T00:02:00.000Z", prior_rpc_receipt_sha256: "a".repeat(64), product_supervisor_state: "NOT_RUNNING", product_supervisor_pid: null, quiescence_evidence: { affirmative: true, gatewayLaunchdPid: "-", supervisorLaunchdPid: "-", noGatewayListener: true, priorGatewayPidAbsent: true, priorSupervisorPidAbsent: true } },
      source_commands: QUIESCED_COMMANDS,
      source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }],
    };
    expect(verifySignedReceipt({ receipt: createSignedReceipt({ payload, key }), key, expectedHost: "example-mac", now: new Date("2026-10-04T00:04:30.000Z"), maxAgeMs: 300_000 })).toMatchObject({ overall: "PASS", runtime: { gateway_state: "STOPPED_EXPECTED" } });
    payload.runtime.prior_rpc_receipt_sha256 = null as unknown as string;
    expect(() => verifySignedReceipt({ receipt: createSignedReceipt({ payload, key }), key, expectedHost: "example-mac", now: new Date("2026-10-04T00:04:30.000Z"), maxAgeMs: 300_000 })).toThrow("quiescence evidence or RPC binding");
  });

  it("rejects missing required fields and invalid signatures", () => {
    const key = Buffer.alloc(32, 9);
    const incomplete = createSignedReceipt({
      payload: { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "example-mac", checks: { github_dns: "PASS" }, overall: "PASS", runtime: RUNNING_RUNTIME, source_commands: RUNNING_COMMANDS, source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] },
      key,
    });
    expect(() => verifySignedReceipt({ receipt: incomplete, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("required");

    const valid = createSignedReceipt({
      payload: { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "example-mac", checks: PASS_CHECKS, overall: "PASS", runtime: RUNNING_RUNTIME, source_commands: RUNNING_COMMANDS, source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] },
      key,
    });
    valid.payload.source_commands[0].command = "forged command";
    expect(() => verifySignedReceipt({ receipt: valid, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("signature");
  });

  it("rejects signed receipts whose source command failed its expected outcome", () => {
    const key = Buffer.alloc(32, 11);
    const receipt = createSignedReceipt({
      payload: { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "example-mac", checks: PASS_CHECKS, overall: "PASS", runtime: RUNNING_RUNTIME, source_commands: [{ command: "launchctl list", spawned: true, completed: true, exit_status: 1, expected_exit_status: 0 }], source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] },
      key,
    });
    expect(() => verifySignedReceipt({ receipt, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("source command outcome unexpected");
  });

  it("requires authenticated RPC and exact launchd-to-runtime PID binding for a running receipt", () => {
    const key = Buffer.alloc(32, 13);
    const base = { schema: "m1b-host-preflight-v1", observed_at: "2026-10-04T00:00:00.000Z", host: "example-mac", checks: PASS_CHECKS, overall: "PASS", runtime: RUNNING_RUNTIME, source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }] };
    const missingRpc = createSignedReceipt({ payload: { ...base, source_commands: RUNNING_COMMANDS.filter((entry) => entry.command !== "openclaw gateway status --require-rpc --json") }, key });
    expect(() => verifySignedReceipt({ receipt: missingRpc, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("runtime evidence");

    const mismatchedSupervisor = RUNNING_COMMANDS.map((entry) => entry.command === "launchctl list Product supervisor" ? { ...entry, observed_product_supervisor_launchd_pid: "999" } : entry);
    const mismatch = createSignedReceipt({ payload: { ...base, source_commands: mismatchedSupervisor }, key });
    expect(() => verifySignedReceipt({ receipt: mismatch, key, expectedHost: "example-mac", now: new Date("2026-10-04T00:01:00.000Z"), maxAgeMs: 300_000 })).toThrow("runtime evidence");
  });

  it("requires affirmative stopped launchd, listener, and prior-PID evidence", () => {
    const evidence = {
      launchctlExitStatus: 0,
      launchctlOutput: "-\t0\tai.openclaw.gateway\n-\t0\tcom.koki.idea-foundry.production-v1-supervisor\n",
      launchctlSpawned: true,
      launchctlCompleted: true,
      listenerProbe: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
      priorGatewayProcess: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
      priorSupervisorProcess: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
    };
    expect(assessQuiescedRuntime(evidence).pass).toBe(true);
    expect(assessQuiescedRuntime({ ...evidence, launchctlExitStatus: 1 }).pass).toBe(false);
    expect(assessQuiescedRuntime({ ...evidence, launchctlOutput: "123\t0\tai.openclaw.gateway\n-\t0\tcom.koki.idea-foundry.production-v1-supervisor\n" }).pass).toBe(false);
    expect(assessQuiescedRuntime({ ...evidence, listenerProbe: { spawned: true, completed: true, exit_status: 0, stdout: "PID 123" } }).pass).toBe(false);
    expect(assessQuiescedRuntime({ ...evidence, priorGatewayProcess: { spawned: true, completed: true, exit_status: 0, stdout: "openclaw gateway", stderr: "" } }).pass).toBe(false);
    expect(assessQuiescedRuntime({ ...evidence, listenerProbe: { spawned: false, completed: false, exit_status: 1, stdout: "" } }).pass).toBe(false);
  });

  it("accepts macOS launchctl omission and ps exit 1 as affirmative stopped evidence", () => {
    const evidence = {
      launchctlExitStatus: 0,
      launchctlOutput: "",
      launchctlSpawned: true,
      launchctlCompleted: true,
      listenerProbe: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
      priorGatewayProcess: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
      priorSupervisorProcess: { spawned: true, completed: true, exit_status: 1, expected_exit_status: 1, stdout: "", stderr: "" },
    };
    expect(assessQuiescedRuntime(evidence)).toMatchObject({
      pass: true,
      gatewayLaunchdPid: "-",
      supervisorLaunchdPid: "-",
      noGatewayListener: true,
      priorGatewayPidAbsent: true,
      priorSupervisorPidAbsent: true,
    });
  });

  it("serializes process probe emptiness without retaining command output", async () => {
    // @ts-expect-error Scripts are ESM JavaScript; this test verifies runtime exports.
    const { summarizeSourceCommand } = await import("../scripts/host-preflight/receipt.mjs");
    expect(summarizeSourceCommand({
      name: "ps prior PID absent",
      spawned: true,
      completed: true,
      exit_status: 1,
      expected_exit_status: 1,
      expected_nonzero_reason: "PID no longer exists",
      stdout: "",
      stderr: "",
    })).toEqual({
      command: "ps prior PID absent",
      spawned: true,
      completed: true,
      exit_status: 1,
      expected_exit_status: 1,
      expected_nonzero_reason: "PID no longer exists",
      stdout_empty: true,
      stderr_empty: true,
    });
  });

  it("rejects quiescence booleans that are not backed by the required source-command records", () => {
    const key = Buffer.alloc(32, 12);
    const payload = {
      schema: "m1b-host-preflight-v1",
      observed_at: "2026-10-04T00:04:00.000Z",
      host: "example-mac",
      checks: PASS_CHECKS,
      overall: "PASS",
      runtime: { gateway_state: "STOPPED_EXPECTED", openclaw_pid: 123, gateway_launchd_pid: "-", openclaw_listener_pids: [], openclaw_rpc_observed_at: "2026-10-04T00:02:00.000Z", prior_rpc_receipt_sha256: "a".repeat(64), product_supervisor_state: "NOT_RUNNING", product_supervisor_pid: null, quiescence_evidence: { affirmative: true, gatewayLaunchdPid: "-", supervisorLaunchdPid: "-", noGatewayListener: true, priorGatewayPidAbsent: true, priorSupervisorPidAbsent: true } },
      source_commands: [SUCCESS_COMMAND],
      source_scripts: [{ path: "preflight.mjs", sha256: "f".repeat(64) }],
    };
    expect(() => verifySignedReceipt({ receipt: createSignedReceipt({ payload, key }), key, expectedHost: "example-mac", now: new Date("2026-10-04T00:04:30.000Z"), maxAgeMs: 300_000 })).toThrow("quiescence evidence");
  });
});
