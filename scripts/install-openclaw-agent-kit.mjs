#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApprovalEntry } from "./openclaw/policy-template.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillName = "agent-kit-issue-readonly";
const bridgeName = "agent-kit-openclaw-run";
const sourceSkill = path.join(root, "integrations", "openclaw", "skills", skillName, "SKILL.md");
const bridgePath = path.join(root, "bin", bridgeName);
const GENERIC_BINS = new Set(["node", "bash", "zsh", "sh", "npm", "npx", "python", "osascript", "codex"]);

function resolveWorkspace(env = process.env) {
  const workspace = env.OPENCLAW_WORKSPACE_DIR_FOR_TEST ?? path.join(process.env.HOME ?? "", ".openclaw");
  if (workspace.split(/[\\/]+/).includes("..")) throw new Error("OpenClaw workspace must not contain path traversal");
  const resolved = path.resolve(workspace);
  const allowedRoot = env.OPENCLAW_WORKSPACE_DIR_FOR_TEST
    ? path.resolve(path.dirname(env.OPENCLAW_WORKSPACE_DIR_FOR_TEST))
    : path.resolve(process.env.HOME ?? "");
  if (!resolved.startsWith(`${allowedRoot}${path.sep}`) && resolved !== allowedRoot) {
    throw new Error(`OpenClaw workspace must be under ${allowedRoot}`);
  }
  return resolved;
}

function resolveLocalBinDir(env = process.env) {
  if (env.AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST) {
    const dir = path.resolve(env.AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST);
    if (dir.split(/[\\/]+/).includes("..")) throw new Error("local bin dir must not contain path traversal");
    return dir;
  }
  return path.join(os.homedir(), ".local", "bin");
}

function skillNameFromContents(contents) {
  const match = String(contents).match(/^name:\s*(.+)\s*$/m);
  return match ? match[1].trim() : null;
}

function copySkillAtomic(source, destination) {
  const contents = fs.readFileSync(source);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) {
    const existing = fs.readFileSync(destination);
    if (existing.equals(contents)) return "unchanged";
    const existingName = skillNameFromContents(existing);
    if (existingName !== skillName) {
      throw new Error(`Existing skill differs and is not managed by this installer: ${destination}`);
    }
  }
  const temp = path.join(path.dirname(destination), `.SKILL.md.${process.pid}.tmp`);
  fs.writeFileSync(temp, contents, { mode: 0o644 });
  fs.renameSync(temp, destination);
  return fs.existsSync(destination) ? "installed" : "failed";
}

function assertSafeBridgeName(name) {
  if (name !== bridgeName) throw new Error(`Refusing to install non-dedicated bridge name: ${name}`);
  if (GENERIC_BINS.has(name)) throw new Error(`Refusing to install generic executable: ${name}`);
}

function installBridgeSymlink(targetBridge, localBinDir) {
  assertSafeBridgeName(path.basename(targetBridge));
  if (!fs.existsSync(targetBridge)) throw new Error(`Bridge executable missing: ${targetBridge}`);
  const linkPath = path.join(localBinDir, bridgeName);
  fs.mkdirSync(localBinDir, { recursive: true });

  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {
    existing = null;
  }
  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`Existing local bin entry is not a symlink: ${linkPath}`);
    }
    const current = fs.readlinkSync(linkPath);
    const resolvedCurrent = path.isAbsolute(current) ? current : path.resolve(path.dirname(linkPath), current);
    if (path.resolve(resolvedCurrent) === path.resolve(targetBridge)) return "unchanged";
    throw new Error(`Existing symlink points elsewhere: ${linkPath} -> ${current}`);
  }

  const temp = path.join(localBinDir, `.${bridgeName}.${process.pid}.tmp`);
  try {
    fs.symlinkSync(path.resolve(targetBridge), temp);
    fs.renameSync(temp, linkPath);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
  return "installed";
}

function hasBinOnPath(bin, pathEnv = process.env.PATH ?? "") {
  const parts = pathEnv.split(path.delimiter).filter(Boolean);
  for (const part of parts) {
    const candidate = path.join(part, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function printPlan(workspace, localBinDir) {
  const destination = path.join(workspace, "skills", skillName, "SKILL.md");
  const linkPath = path.join(localBinDir, bridgeName);
  const approval = buildApprovalEntry(bridgePath);
  const pathEligible = hasBinOnPath(bridgeName);
  const localBinOnPath = (process.env.PATH ?? "").split(path.delimiter).some((part) => path.resolve(part) === path.resolve(localBinDir));

  console.log("mode=dry-run");
  console.log(`skillDestination=${destination}`);
  console.log(`bridgeSource=${bridgePath}`);
  console.log(`bridgeLocalBin=${linkPath}`);
  console.log(`bridgeInstallMethod=symlink-to-local-bin`);
  console.log(`pathEligibility=${pathEligible ? "bin-found" : "bin-missing"}`);
  console.log(`localBinOnPath=${localBinOnPath ? "yes" : "no"}`);
  console.log(`approvalsTargetPath=${approval.command}`);
  console.log("approvalsNote=OpenClaw 2026.3.2 live allowlist is path-only; allowlist both the repo bridge path and ~/.local/bin/agent-kit-openclaw-run symlink; keep security=allowlist ask=off askFallback=deny autoAllowSkills=off; tools.alsoAllow=[exec] with profile=messaging (not tools.allow); do not allowlist generic shells");
  console.log("optionalArgPatternTemplate=available-in-policy-template-only-not-applied-by-installer");
  console.log("requiredEnv=AGENT_KIT_OPENCLAW_REPO_MAP_FILE");
  console.log("requiredEnv=AGENT_KIT_ALLOWED_REPOS");
  console.log("requiredEnv=AGENT_KIT_WORKTREE_ROOT");
  console.log("gatewayRestartRequired=yes-after-apply-if-skill-or-path-changed");
  console.log("secretsPrinted=false");
}

function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply" && arg !== "--dry-run")) {
    console.error("Unsupported option");
    process.exitCode = 1;
    return;
  }
  const apply = args.includes("--apply");
  try {
    const workspace = resolveWorkspace();
    const localBinDir = resolveLocalBinDir();
    if (!apply) {
      printPlan(workspace, localBinDir);
      return;
    }
    const destination = path.join(workspace, "skills", skillName, "SKILL.md");
    const skillInstall = copySkillAtomic(sourceSkill, destination);
    const bridgeInstall = installBridgeSymlink(bridgePath, localBinDir);
    console.log("mode=apply");
    console.log(`skillInstall=${skillInstall}`);
    console.log(`skillDestination=${destination}`);
    console.log(`bridgeInstall=${bridgeInstall}`);
    console.log(`bridgeLocalBin=${path.join(localBinDir, bridgeName)}`);
    console.log("approvalsChanged=false");
    console.log("gatewayRestartRequired=yes");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

main();
