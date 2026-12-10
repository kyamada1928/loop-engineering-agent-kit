#!/usr/bin/env node
/**
 * CI orchestrator for the reusable agent doctor workflow.
 *
 * Env:
 *   AGENT_KIT_ROOT   — checkout path of koki-agent-kit
 *   CALLER_ROOT      — caller repository root (GITHUB_WORKSPACE)
 *   WORKING_DIRECTORY — relative project root inside caller (default ".")
 *   CONFIG_PATH      — relative config path (default ".agent-kit.yml")
 *   AGENTS_PATH      — relative AGENTS.md path (default "AGENTS.md")
 *   GITHUB_STEP_SUMMARY — optional summary file
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function requireEnv(name) {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

function resolveUnderRoot(root, relativePath, label) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath);
  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;
  if (resolved !== resolvedRoot && !resolved.startsWith(rootWithSep)) {
    throw new Error(`${label} escapes project root: ${relativePath}`);
  }
  return resolved;
}

function runNode(scriptPath, args, options = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    ...options,
  });
}

function pathExists(target) {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

function readProjectType(configPath, agentKitRoot) {
  try {
    const require = createRequire(path.join(agentKitRoot, "package.json"));
    const yaml = require("yaml");
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = yaml.parse(raw);
    const type = parsed?.project?.type;
    return typeof type === "string" ? type : "unknown";
  } catch {
    return "unknown";
  }
}

function readAgentKitVersion(agentKitRoot) {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(agentKitRoot, "package.json"), "utf8"),
    );
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function main() {
  let callerRoot;
  let agentKitRoot;
  let projectRoot;
  let configPath;
  let agentsPath;

  try {
    callerRoot = path.resolve(requireEnv("CALLER_ROOT"));
    agentKitRoot = path.resolve(requireEnv("AGENT_KIT_ROOT"));
    const workingDirectory = process.env.WORKING_DIRECTORY || ".";
    const configRelative = process.env.CONFIG_PATH || ".agent-kit.yml";
    const agentsRelative = process.env.AGENTS_PATH || "AGENTS.md";

    projectRoot = resolveUnderRoot(callerRoot, workingDirectory, "working-directory");
    configPath = resolveUnderRoot(projectRoot, configRelative, "config-path");
    agentsPath = resolveUnderRoot(projectRoot, agentsRelative, "agents-path");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  if (!pathExists(configPath)) {
    console.error(`Missing config file: ${configPath}`);
    process.exitCode = 1;
    return;
  }
  if (!pathExists(agentsPath)) {
    console.error(`Missing AGENTS file: ${agentsPath}`);
    process.exitCode = 1;
    return;
  }

  const cliPath = path.join(agentKitRoot, "dist", "cli.js");
  if (!pathExists(cliPath)) {
    console.error(`Built CLI not found: ${cliPath}`);
    process.exitCode = 1;
    return;
  }

  const reportPath = path.join(
    os.tmpdir(),
    `agent-kit-doctor-${process.pid}-${Date.now()}.json`,
  );

  const doctor = spawnSync(process.execPath, [cliPath, "doctor", "--json"], {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });

  const doctorExit =
    typeof doctor.status === "number" ? doctor.status : doctor.signal ? 2 : 2;

  // doctor --json prints JSON to stdout; capture even on FAIL (exit 1).
  const stdout = doctor.stdout || "";
  const stderr = doctor.stderr || "";
  if (stderr.trim()) {
    console.error(stderr.trimEnd());
  }

  try {
    fs.writeFileSync(reportPath, stdout, "utf8");
  } catch (error) {
    console.error(
      `Failed to write doctor report: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  if (doctor.error) {
    console.error(`Failed to launch agent-kit: ${doctor.error.message}`);
    process.exitCode = 1;
    return;
  }

  const agentKitVersion = readAgentKitVersion(agentKitRoot);
  const projectType = readProjectType(configPath, agentKitRoot);
  const renderScript = path.join(scriptDir, "render-doctor-summary.mjs");
  const summaryArgs = [
    "--report",
    reportPath,
    "--exit-code",
    String(doctorExit),
    "--agent-kit-version",
    agentKitVersion,
    "--node-version",
    process.version,
    "--os",
    `${os.type()} ${os.release()} (${process.platform}/${os.arch()})`,
    "--project-type",
    projectType,
  ];
  if (process.env.GITHUB_STEP_SUMMARY) {
    summaryArgs.push("--summary-file", process.env.GITHUB_STEP_SUMMARY);
  }

  const render = runNode(renderScript, summaryArgs, { stdio: "inherit" });
  const renderExit =
    typeof render.status === "number" ? render.status : 1;

  const assertScript = path.join(scriptDir, "assert-clean-worktree.mjs");
  const clean = runNode(assertScript, ["--repo", callerRoot], {
    stdio: "inherit",
  });
  const cleanExit = typeof clean.status === "number" ? clean.status : 1;

  try {
    fs.unlinkSync(reportPath);
  } catch {
    // ignore cleanup errors
  }

  if (cleanExit !== 0) {
    process.exitCode = 1;
    return;
  }
  if (renderExit !== 0) {
    process.exitCode = 1;
    return;
  }
  if (doctorExit === 2) {
    process.exitCode = 1;
    return;
  }

  process.exitCode = 0;
}

main();
