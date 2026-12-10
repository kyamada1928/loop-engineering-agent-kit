#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { assessHostChecks, assessQuiescedRuntime, createSignedReceipt, HOST_PREFLIGHT_SCHEMA, HOST_RECEIPT_MAX_AGE_MS, summarizeSourceCommand, verifySignedReceipt } from "./receipt.mjs";

const PRODUCT_PATH = "/Users/example/workplaces/idea-foundry";
const DEVELOPMENT_PATH = "/Users/example/workplaces/koki-agent-kit";
const OLD_REPOSITORY = "kyamada1928/idea-foundry";
const TARGET_REPOSITORY = "kyamada1928/loop-engineering-product";
const REQUIRED_PRODUCT_MAIN = "683e10fbc2de3d30b124703af7fc8b50edd108db";
const REQUIRED_DEVELOPMENT_MAIN = "959bb8a02eafe95815ec864ee3ed71192abe36c8";

function run(name, command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: options.timeout ?? 12_000, stdio: ["ignore", "pipe", "pipe"], shell: false });
  return {
    name,
    spawned: result.error === undefined,
    completed: result.error === undefined && result.signal === null && Number.isInteger(result.status),
    exit_status: Number.isInteger(result.status) ? result.status : 1,
    expected_exit_status: options.expectedExitStatus ?? 0,
    ...(options.expectedNonzeroReason ? { expected_nonzero_reason: options.expectedNonzeroReason } : {}),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function hasAddress(probe) { return probe.exit_status === 0 && /(?:ip_address|IPv6_address):\s*\S+/.test(probe.stdout); }
function parseJson(probe) { try { return JSON.parse(probe.stdout); } catch { return null; } }
function hostName() { return os.hostname().replace(/\.local$/i, ""); }
function gitMain(repoPath, compatibilityCommit) {
  const remote = run(`${repoPath}: git ls-remote origin main`, "git", ["-C", repoPath, "ls-remote", "origin", "refs/heads/main"]);
  const sha = remote.stdout.trim().split(/\s+/)[0];
  const tracked = run(`${repoPath}: git rev-parse origin/main`, "git", ["-C", repoPath, "rev-parse", "origin/main"]);
  const ancestor = run(`${repoPath}: git merge-base compatibility`, "git", ["-C", repoPath, "merge-base", "--is-ancestor", compatibilityCommit, "origin/main"]);
  const validSha = /^[0-9a-f]{40}$/i.test(sha);
  const trackedSha = tracked.stdout.trim().toLowerCase();
  return { probe: remote, trackedProbe: tracked, ancestorProbe: ancestor, sha: validSha ? sha.toLowerCase() : null, compatible: validSha && trackedSha === sha.toLowerCase() && ancestor.exit_status === 0 };
}

function collectHostEvidence({ priorRpcEvidence = null } = {}) {
  const probes = [];
  const rounds = [];
  for (let round = 1; round <= 3; round += 1) {
    const githubDns = run(`round ${round}: dscacheutil github.com`, "dscacheutil", ["-q", "host", "-a", "name", "github.com"]);
    const apiDns = run(`round ${round}: dscacheutil api.github.com`, "dscacheutil", ["-q", "host", "-a", "name", "api.github.com"]);
    const https = run(`round ${round}: curl api.github.com`, "curl", ["--silent", "--show-error", "--max-time", "8", "-o", "/dev/null", "-w", "%{http_code}", "https://api.github.com"]);
    const auth = run(`round ${round}: gh api user`, "gh", ["api", "user", "--jq", ".login"]);
    const gitTransport = run(`round ${round}: git ls-remote koki-agent-kit main`, "git", ["ls-remote", "https://github.com/kyamada1928/koki-agent-kit.git", "refs/heads/main"]);
    const roundPassed = hasAddress(githubDns) && hasAddress(apiDns) && https.exit_status === 0 && /^2\d\d$/.test(https.stdout.trim()) && auth.exit_status === 0 && /^[A-Za-z0-9-]+$/.test(auth.stdout.trim()) && gitTransport.exit_status === 0 && /^[0-9a-f]{40}\s+refs\/heads\/main$/im.test(gitTransport.stdout);
    rounds.push(roundPassed);
    probes.push(...[githubDns, apiDns, https, auth, gitTransport].map(({ name, spawned, completed, exit_status, expected_exit_status }) => ({ command: name, spawned, completed, exit_status, expected_exit_status })));
  }
  const oldRepoProbe = run("gh api old Product repository", "gh", ["api", `repos/${OLD_REPOSITORY}`]);
  const targetProbe = run("gh api target Product repository", "gh", ["api", `repos/${TARGET_REPOSITORY}`], { expectedExitStatus: 1, expectedNonzeroReason: "Target repository must be absent (GitHub REST 404)" });
  const oldRepo = parseJson(oldRepoProbe);
  const targetAbsent = targetProbe.exit_status !== 0 && /(?:HTTP 404|Not Found)/i.test(targetProbe.stderr);
  const productMain = gitMain(PRODUCT_PATH, REQUIRED_PRODUCT_MAIN);
  const developmentMain = gitMain(DEVELOPMENT_PATH, REQUIRED_DEVELOPMENT_MAIN);
  const supervisorProbe = run("launchctl list Product supervisor", "launchctl", ["list"]);
  const gatewayRow = supervisorProbe.stdout.split("\n").find((line) => line.trim().split(/\s+/).at(-1) === "ai.openclaw.gateway");
  const gatewayLaunchdPid = gatewayRow ? gatewayRow.trim().split(/\s+/)[0] : (supervisorProbe.exit_status === 0 ? "-" : null);
  const supervisorRow = supervisorProbe.stdout.split("\n").find((line) => line.trim().split(/\s+/).at(-1) === "com.koki.idea-foundry.production-v1-supervisor");
  const supervisorPid = supervisorRow ? supervisorRow.trim().split(/\s+/)[0] : (supervisorProbe.exit_status === 0 ? "-" : null);
  supervisorProbe.observed_gateway_launchd_pid = gatewayLaunchdPid ?? "MISSING";
  supervisorProbe.observed_product_supervisor_launchd_pid = supervisorPid ?? "MISSING";
  let openclawProbe;
  let openclaw;
  let openclawPid = null;
  let listenerPids = [];
  let quiescenceEvidence = null;
  let priorRpcFresh = false;
  let openclawRpcObservedAt = new Date().toISOString();
  if (priorRpcEvidence) {
    priorRpcFresh = Date.now() - Date.parse(priorRpcEvidence.observedAt) <= HOST_RECEIPT_MAX_AGE_MS;
    const listenerProbe = run("lsof OpenClaw listener absent", "lsof", ["-nP", "-iTCP:18789", "-sTCP:LISTEN"], { expectedExitStatus: 1, expectedNonzeroReason: "No process may listen on the OpenClaw gateway port during quiescence" });
    const priorGatewayProcess = priorRpcEvidence.gatewayPid
      ? run("ps prior OpenClaw PID absent", "ps", ["-p", String(priorRpcEvidence.gatewayPid), "-o", "command="], { expectedExitStatus: 1, expectedNonzeroReason: "The previously observed OpenClaw PID must no longer exist" })
      : { name: "no prior OpenClaw PID", spawned: true, completed: true, notApplicable: true, exit_status: 0, expected_exit_status: 0, stdout: "", stderr: "" };
    const priorSupervisorProcess = priorRpcEvidence.supervisorPid
      ? run("ps prior Product supervisor PID absent", "ps", ["-p", String(priorRpcEvidence.supervisorPid), "-o", "command="], { expectedExitStatus: 1, expectedNonzeroReason: "The previously observed Product supervisor PID must no longer exist" })
      : { name: "no prior Product supervisor PID", spawned: true, completed: true, notApplicable: true, exit_status: 0, expected_exit_status: 0, stdout: "", stderr: "" };
    quiescenceEvidence = assessQuiescedRuntime({
      launchctlExitStatus: supervisorProbe.exit_status,
      launchctlSpawned: supervisorProbe.spawned,
      launchctlCompleted: supervisorProbe.completed,
      launchctlOutput: supervisorProbe.stdout,
      listenerProbe,
      priorGatewayProcess,
      priorSupervisorProcess,
    });
    openclawRpcObservedAt = priorRpcEvidence.observedAt;
    openclawPid = priorRpcEvidence.gatewayPid;
    probes.push(listenerProbe);
    probes.push(priorGatewayProcess, priorSupervisorProcess);
  } else {
    openclawProbe = run("openclaw gateway status --require-rpc --json", "openclaw", ["gateway", "status", "--require-rpc", "--json"], { timeout: 20_000 });
    openclaw = parseJson(openclawProbe);
    openclawPid = openclaw?.service?.runtime?.pid;
    listenerPids = [...new Set((openclaw?.port?.listeners ?? []).map((listener) => listener.pid))];
  }
  const gatewayStopped = quiescenceEvidence?.pass === true;
  const productSupervisorKnown = supervisorProbe.exit_status === 0 && (supervisorPid === "-" || /^\d+$/.test(supervisorPid ?? ""));
  const productSupervisorState = productSupervisorKnown && supervisorPid !== "-" ? "RUNNING" : "NOT_RUNNING";
  const checks = {
    github_dns: rounds.every(Boolean) ? "PASS" : "FAIL",
    api_dns: rounds.every(Boolean) ? "PASS" : "FAIL",
    github_api: rounds.every(Boolean) ? "PASS" : "FAIL",
    github_auth: rounds.every(Boolean) ? "PASS" : "FAIL",
    git_transport: rounds.every(Boolean) ? "PASS" : "FAIL",
    old_repo: oldRepo?.full_name?.toLowerCase() === OLD_REPOSITORY && oldRepo?.default_branch === "main" ? "EXISTS" : "FAIL",
    target_repo: targetAbsent && targetProbe.exit_status === targetProbe.expected_exit_status ? "ABSENT" : "EXISTS_OR_UNKNOWN",
    admin: oldRepo?.permissions?.admin === true ? "PASS" : "FAIL",
    product_main: productMain.compatible && oldRepo?.default_branch === "main" ? "PASS" : "FAIL",
    development_main: developmentMain.compatible ? "PASS" : "FAIL",
    openclaw_rpc: priorRpcFresh
      ? (gatewayStopped ? "PASS" : "FAIL")
      : openclawProbe.exit_status === 0 && openclaw?.service?.runtime?.status === "running" && Number.isInteger(openclawPid) && listenerPids.length === 1 && listenerPids[0] === openclawPid && gatewayLaunchdPid === String(openclawPid) ? "PASS" : "FAIL",
    product_supervisor: productSupervisorKnown ? "KNOWN" : "UNKNOWN",
  };
  probes.push(...[oldRepoProbe, targetProbe, productMain.probe, productMain.trackedProbe, productMain.ancestorProbe, developmentMain.probe, developmentMain.trackedProbe, developmentMain.ancestorProbe, ...(openclawProbe ? [openclawProbe] : []), supervisorProbe].map(({ name, spawned, completed, exit_status, expected_exit_status, expected_nonzero_reason, stdout, stderr, notApplicable, observed_gateway_launchd_pid, observed_product_supervisor_launchd_pid }) => ({
    command: name,
    spawned,
    completed,
    exit_status,
    expected_exit_status,
    ...(expected_nonzero_reason ? { expected_nonzero_reason } : {}),
    ...(stdout !== undefined ? { stdout_empty: !String(stdout).trim() } : {}),
    ...(stderr !== undefined ? { stderr_empty: !String(stderr).trim() } : {}),
    ...(notApplicable ? { not_applicable: true } : {}),
    ...(observed_gateway_launchd_pid ? { observed_gateway_launchd_pid } : {}),
    ...(observed_product_supervisor_launchd_pid ? { observed_product_supervisor_launchd_pid } : {}),
  })));
  if (priorRpcEvidence) probes.push({ command: "verified pre-quiescence authenticated RPC receipt", spawned: true, completed: true, exit_status: priorRpcFresh && gatewayStopped ? 0 : 1, expected_exit_status: 0 });
  const assessment = assessHostChecks(checks, { observation: process.env.SANDBOX_OBSERVATION ?? "NOT_RECORDED" });
  const payload = {
    schema: HOST_PREFLIGHT_SCHEMA,
    observed_at: new Date().toISOString(),
    host: hostName(),
    source_scripts: [fileURLToPath(import.meta.url), fileURLToPath(new URL("./receipt.mjs", import.meta.url))].map((scriptPath) => ({ path: scriptPath, sha256: crypto.createHash("sha256").update(fs.readFileSync(scriptPath)).digest("hex") })),
    checks,
    refs: { product_main: productMain.sha, development_main: developmentMain.sha },
    repository: { old_id: oldRepo?.id ?? null, old_default_branch: oldRepo?.default_branch ?? null },
    runtime: {
      gateway_state: priorRpcFresh ? (gatewayStopped ? "STOPPED_EXPECTED" : "RUNNING") : "RUNNING",
      openclaw_pid: openclawPid ?? null,
      gateway_launchd_pid: gatewayLaunchdPid,
      openclaw_listener_pids: listenerPids,
      openclaw_rpc_observed_at: priorRpcEvidence?.observedAt ?? openclawRpcObservedAt,
      prior_rpc_receipt_sha256: priorRpcEvidence?.receiptSha256 ?? null,
      product_supervisor_state: productSupervisorState,
      product_supervisor_pid: supervisorPid && supervisorPid !== "-" ? Number(supervisorPid) : null,
      quiescence_evidence: quiescenceEvidence ? { affirmative: quiescenceEvidence.pass, ...quiescenceEvidence } : null,
    },
    source_commands: probes.map(summarizeSourceCommand),
    diagnostics: assessment.diagnostics,
    overall: assessment.overall,
  };
  return payload;
}

function privateDirectory() {
  const dir = path.join(os.homedir(), ".local", "state", "koki-agent-kit", "host-preflight");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (process.platform === "darwin" && (stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid())) throw new Error("Host receipt directory must be owned by current user with mode 0700 and must not be a symlink");
  return dir;
}

function signingKey(dir) {
  const keyPath = path.join(dir, "receipt.key");
  try {
    const fd = fs.openSync(keyPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try { fs.writeFileSync(fd, crypto.randomBytes(32)); } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(keyPath);
  if (stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) throw new Error("Host receipt key must be owned by current user with mode 0600 and must not be a symlink");
  return fs.readFileSync(keyPath);
}

function existingSigningKey(dir) {
  const keyPath = path.join(dir, "receipt.key");
  const stat = fs.lstatSync(keyPath);
  if (stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) throw new Error("Host receipt key must be owned by current user with mode 0600 and must not be a symlink");
  return fs.readFileSync(keyPath);
}

function writeReceipt(dir, receipt, outputPath) {
  const target = outputPath ?? path.join(dir, "receipts", `${receipt.payload.observed_at.replace(/[:.]/g, "-")}-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const receiptDirectory = fs.lstatSync(path.dirname(target));
  if (receiptDirectory.isSymbolicLink() || (receiptDirectory.mode & 0o777) !== 0o700 || receiptDirectory.uid !== process.getuid()) throw new Error("Receipt directory must be owned by current user with mode 0700 and must not be a symlink");
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { fs.linkSync(temp, target); } finally { fs.unlinkSync(temp); }
  return target;
}

function main(argv) {
  const verifyAt = argv.indexOf("--verify");
  const outputAt = argv.indexOf("--output");
  const afterQuiesceAt = argv.indexOf("--after-quiesce");
  if (verifyAt >= 0) {
    const receiptPath = argv[verifyAt + 1];
    if (!receiptPath || !path.isAbsolute(receiptPath)) throw new Error("--verify requires an absolute receipt path");
    const dir = path.join(os.homedir(), ".local", "state", "koki-agent-kit", "host-preflight");
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || (dirStat.mode & 0o777) !== 0o700 || dirStat.uid !== process.getuid()) throw new Error("Host receipt directory security check failed");
    const receiptStat = fs.lstatSync(receiptPath);
    if (receiptStat.isSymbolicLink() || (receiptStat.mode & 0o777) !== 0o600 || receiptStat.uid !== process.getuid()) throw new Error("Host receipt file security check failed");
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    const payload = verifySignedReceipt({ receipt, key: existingSigningKey(dir), expectedHost: hostName(), now: new Date(), maxAgeMs: HOST_RECEIPT_MAX_AGE_MS });
    for (const source of payload.source_scripts) {
      const sourceStat = fs.lstatSync(source.path);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || crypto.createHash("sha256").update(fs.readFileSync(source.path)).digest("hex") !== source.sha256) throw new Error("Receipt source script hash mismatch");
    }
    process.stdout.write(`${JSON.stringify({ overall: payload.overall, host: payload.host, observed_at: payload.observed_at, receipt: receiptPath })}\n`);
    return 0;
  }
  const output = outputAt >= 0 ? argv[outputAt + 1] : null;
  if (outputAt >= 0 && (!output || !path.isAbsolute(output))) throw new Error("--output requires an absolute path");
  const dir = privateDirectory();
  let priorRpcEvidence = null;
  if (afterQuiesceAt >= 0) {
    const priorPath = argv[afterQuiesceAt + 1];
    if (!priorPath || !path.isAbsolute(priorPath)) throw new Error("--after-quiesce requires an absolute pre-quiescence receipt path");
    const previous = JSON.parse(fs.readFileSync(priorPath, "utf8"));
    const verified = verifySignedReceipt({ receipt: previous, key: existingSigningKey(dir), expectedHost: hostName(), now: new Date(), maxAgeMs: HOST_RECEIPT_MAX_AGE_MS });
    if (verified.checks.openclaw_rpc !== "PASS" || verified.runtime.gateway_state !== "RUNNING") throw new Error("pre-quiescence receipt must prove a running authenticated OpenClaw RPC");
    priorRpcEvidence = {
      observedAt: verified.runtime.openclaw_rpc_observed_at,
      gatewayPid: verified.runtime.openclaw_pid,
      supervisorPid: verified.runtime.product_supervisor_pid,
      receiptSha256: crypto.createHash("sha256").update(fs.readFileSync(priorPath)).digest("hex"),
    };
  }
  const payload = collectHostEvidence({ priorRpcEvidence });
  const receipt = createSignedReceipt({ payload, key: signingKey(dir) });
  const receiptPath = writeReceipt(dir, receipt, output);
  process.stdout.write(`${JSON.stringify({ overall: payload.overall, host: payload.host, observed_at: payload.observed_at, receipt: receiptPath, checks: payload.checks })}\n`);
  return payload.overall === "PASS" ? 0 : 1;
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; }
