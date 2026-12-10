import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const smokeNpmCache = path.join(os.tmpdir(), "agent-kit-smoke-npm-cache");

/**
 * Resolve the npm JS entry shipped with Node. Calling npm.cmd via spawnSync
 * with shell:false raises EINVAL on modern Windows/Node runners.
 */
function resolveNpmCliJs() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (globalRoot.length > 0) candidates.push(path.join(globalRoot, "npm", "bin", "npm-cli.js"));
  } catch {
    // Fall back to Node-relative layouts; missing npm is reported below.
  }
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate npm-cli.js near Node binary (${process.execPath}). Checked:\n${candidates.join("\n")}`,
  );
}

const npmCliJs = resolveNpmCliJs();

function spawnOptions(options = {}) {
  return {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    ...options,
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, spawnOptions(options));
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.toString() ?? "";
    const stdout = result.stdout?.toString() ?? "";
    throw new Error(
      `Command failed (${command} ${args.join(" ")}): exit ${result.status}\n${stdout}\n${stderr}`,
    );
  }
  return result;
}

function runAllowFail(command, args, options = {}) {
  return spawnSync(command, args, spawnOptions(options));
}

function runNpm(args, options = {}) {
  return run(process.execPath, [npmCliJs, ...args], {
    env: {
      ...process.env,
      npm_config_cache: smokeNpmCache,
    },
    ...options,
  });
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log(`[smoke] platform=${process.platform} arch=${process.arch} node=${process.version}`);
  console.log(`[smoke] npm-cli=${npmCliJs}`);

  runNpm(["run", "build"], { cwd: root, stdio: "inherit" });

  const packResult = runNpm(["pack", "--json"], { cwd: root });
  const packJson = JSON.parse(packResult.stdout.trim());
  const tarballName = Array.isArray(packJson)
    ? packJson[0]?.filename
    : packJson.filename;
  if (!tarballName || typeof tarballName !== "string") {
    throw new Error(`Unexpected npm pack --json output: ${packResult.stdout}`);
  }
  const tarballPath = path.join(root, tarballName);
  if (!(await pathExists(tarballPath))) {
    throw new Error(`Packaged tarball not found: ${tarballPath}`);
  }
  console.log(`[smoke] packed ${tarballName}`);

  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-smoke-"));
  const installDir = path.join(workRoot, "consumer with spaces", "日本語プロジェクト");
  await fs.mkdir(installDir, { recursive: true });
  await fs.writeFile(
    path.join(installDir, "package.json"),
    JSON.stringify(
      {
        name: "agent-kit-smoke-consumer",
        private: true,
        description: "日本語を含むスモーク検証用",
      },
      null,
      2,
    ),
  );

  runNpm(["install", tarballPath], { cwd: installDir, stdio: "inherit" });

  const binName = process.platform === "win32" ? "agent-kit.cmd" : "agent-kit";
  const binPath = path.join(installDir, "node_modules", ".bin", binName);
  if (!(await pathExists(binPath))) {
    throw new Error(`Expected bin launcher missing: ${binPath}`);
  }
  console.log(`[smoke] bin launcher present: ${binPath}`);

  const cliJs = path.join(
    installDir,
    "node_modules",
    "@koki",
    "agent-kit",
    "dist",
    "cli.js",
  );
  if (!(await pathExists(cliJs))) {
    throw new Error(`Installed CLI entry missing: ${cliJs}`);
  }

  function runCli(args, cwd, allowFail = false) {
    const runner = allowFail ? runAllowFail : run;
    return runner(process.execPath, [cliJs, ...args], {
      cwd,
      env: process.env,
    });
  }

  // --help via node entry (works on all OS without .cmd spawn)
  const help = runCli(["--help"], installDir);
  if (!help.stdout.includes("init") || !help.stdout.includes("doctor")) {
    throw new Error("agent-kit --help did not list expected commands");
  }
  console.log("[smoke] --help ok");

  // Exercise published bin via npm exec (still through node npm-cli.js)
  runNpm(["exec", "--", "agent-kit", "--help"], {
    cwd: installDir,
    stdio: "inherit",
  });
  console.log("[smoke] npm exec agent-kit --help ok");

  const fixtureDir = path.join(installDir, "fixture-app");
  await fs.mkdir(fixtureDir, { recursive: true });
  await fs.writeFile(
    path.join(fixtureDir, "package.json"),
    JSON.stringify(
      {
        name: "fixture-app",
        private: true,
        dependencies: { next: "15.0.0" },
        scripts: {
          lint: "eslint .",
          test: "vitest run",
          build: "next build",
        },
      },
      null,
      2,
    ),
  );
  await fs.writeFile(path.join(fixtureDir, "package-lock.json"), "{}\n");

  // dry-run must not write
  runCli(["init", "--dry-run"], fixtureDir);
  for (const relative of ["AGENTS.md", ".agent-kit.yml", ".github/workflows/agent.yml"]) {
    if (await pathExists(path.join(fixtureDir, relative))) {
      throw new Error(`dry-run unexpectedly created ${relative}`);
    }
  }
  console.log("[smoke] init --dry-run ok (no files)");

  // init --yes
  runCli(["init", "--yes"], fixtureDir);
  for (const relative of ["AGENTS.md", ".agent-kit.yml", ".github/workflows/agent.yml"]) {
    if (!(await pathExists(path.join(fixtureDir, relative)))) {
      throw new Error(`init --yes did not create ${relative}`);
    }
  }
  console.log("[smoke] init --yes ok");

  // doctor
  runCli(["doctor"], fixtureDir);
  console.log("[smoke] doctor ok (exit 0)");

  const doctorJson = runCli(["doctor", "--json"], fixtureDir);
  const report = JSON.parse(doctorJson.stdout);
  if (typeof report.ok !== "boolean" || !Array.isArray(report.findings)) {
    throw new Error("doctor --json returned unexpected shape");
  }
  if (report.ok !== true) {
    throw new Error(`doctor --json reported failure: ${doctorJson.stdout}`);
  }
  console.log("[smoke] doctor --json ok");

  // overwrite protection
  const conflict = runAllowFail(process.execPath, [cliJs, "init", "--yes"], {
    cwd: fixtureDir,
    env: process.env,
  });
  if (conflict.status === 0) {
    throw new Error("Expected second init without --force to fail");
  }
  console.log("[smoke] overwrite protection ok");

  // cleanup
  await fs.rm(workRoot, { recursive: true, force: true });
  await fs.rm(tarballPath, { force: true });
  console.log("[smoke] all checks passed");
}

main().catch((error) => {
  console.error(`[smoke] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
