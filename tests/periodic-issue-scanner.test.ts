import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-periodic-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeExecutable(dir: string, name: string, body: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, body, { mode: 0o755 });
  return file;
}

function sampleScannerResult(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    timestamp: "2026-07-27T12:00:00.000Z",
    repoKey: "bookshelf",
    candidateFound: false,
    candidateIssueNumber: null,
    eligibilityResult: "not-found",
    reasonCode: "no-eligible-issue",
    dryRun: false,
    dispatchLockAcquired: false,
    claimCreated: false,
    issueStateTransition: "none",
    bridgeInvoked: false,
    bridgeExitCode: null,
    claimState: null,
    ...overrides,
  };
}

async function makeValidLayout(base: string) {
  const repo = path.join(base, "BookShelf");
  const worktreeRoot = path.join(base, "worktrees");
  const stateRoot = path.join(base, "state");
  const configDir = path.join(base, "config");
  const repoMapFile = path.join(configDir, "repo-map.json");
  const configPath = path.join(configDir, "bookshelf-scanner.json");
  const home = path.join(base, "home");
  const binDir = path.join(base, "bin");

  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(worktreeRoot, { recursive: true });
  await fs.mkdir(stateRoot, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await writeJson(repoMapFile, {
    schemaVersion: 1,
    repositories: { bookshelf: repo },
  });
  const config = {
    schemaVersion: 1,
    repoKey: "bookshelf",
    repoMapFile,
    allowedRepos: [repo],
    worktreeRoot,
    stateRoot,
  };
  await writeJson(configPath, config);
  await fs.chmod(configPath, 0o600);

  await writeExecutable(binDir, "node", "#!/bin/sh\nexit 0\n");
  await writeExecutable(binDir, "git", "#!/bin/sh\nexit 0\n");
  await writeExecutable(binDir, "gh", "#!/bin/sh\nexit 0\n");
  await writeExecutable(binDir, "codex", "#!/bin/sh\nexit 0\n");

  return { repo, worktreeRoot, stateRoot, repoMapFile, configPath, config, home, binDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("M-10f periodic scanner config", () => {
  it("accepts valid config and rejects invalid shapes", async () => {
    const base = await makeTempDir("config");
    const layout = await makeValidLayout(base);

    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadAndValidateConfig, buildConfigFromEnv, writeConfigAtomic } = await import("../scripts/periodic-scanner/config.mjs");

    expect(loadAndValidateConfig(layout.configPath)).toEqual(layout.config);

    expect(() => loadAndValidateConfig(path.join(base, "missing.json"))).toThrow(/does not exist/);

    const relativeConfig = path.join(base, "relative.json");
    await writeJson(relativeConfig, {
      ...layout.config,
      worktreeRoot: "relative/path",
    });
    await fs.chmod(relativeConfig, 0o600);
    expect(() => loadAndValidateConfig(relativeConfig)).toThrow(/worktreeRoot must be absolute/);

    await writeJson(layout.configPath, { ...layout.config, extra: true });
    await fs.chmod(layout.configPath, 0o600);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/Unknown config field/);

    await writeJson(layout.configPath, { ...layout.config, schemaVersion: 2 });
    await fs.chmod(layout.configPath, 0o600);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/schemaVersion must be 1/);

    await writeJson(layout.configPath, { ...layout.config, repoKey: "other" });
    await fs.chmod(layout.configPath, 0o600);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/repoKey must be bookshelf/);

    await writeJson(layout.configPath, { ...layout.config, allowedRepos: [] });
    await fs.chmod(layout.configPath, 0o600);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/non-empty array/);

    await fs.chmod(layout.configPath, 0o666);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/mode must be 0600/);
    await fs.chmod(layout.configPath, 0o644);
    expect(() => loadAndValidateConfig(layout.configPath)).toThrow(/mode must be 0600/);
    await fs.chmod(layout.configPath, 0o600);

    const envConfig = buildConfigFromEnv({
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: layout.repoMapFile,
      AGENT_KIT_ALLOWED_REPOS: layout.repo,
      AGENT_KIT_WORKTREE_ROOT: layout.worktreeRoot,
      AGENT_KIT_STATE_ROOT: layout.stateRoot,
    });
    expect(envConfig.repoKey).toBe("bookshelf");

    const newConfigPath = path.join(base, "new-config.json");
    expect(writeConfigAtomic(newConfigPath, layout.config, { dryRun: true })).toBe("would-write");
    expect(await fs.stat(newConfigPath).then(() => true).catch(() => false)).toBe(false);
    expect(writeConfigAtomic(newConfigPath, layout.config)).toBe("written");
    expect(writeConfigAtomic(newConfigPath, layout.config)).toBe("unchanged");
    await writeJson(newConfigPath, { ...layout.config, schemaVersion: 2 });
    await fs.chmod(newConfigPath, 0o600);
    expect(() => writeConfigAtomic(newConfigPath, layout.config)).toThrow(/Refusing to overwrite/);
  });

  itUnix("rejects config not owned by current user", async () => {
    const base = await makeTempDir("owner");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { assertConfigFilePermissions } = await import("../scripts/periodic-scanner/config.mjs");
    const originalGetuid = process.getuid?.bind(process);
    Object.defineProperty(process, "getuid", {
      configurable: true,
      value: () => (originalGetuid ? originalGetuid() : 0) + 1,
    });
    try {
      expect(() => assertConfigFilePermissions(layout.configPath)).toThrow(/owner UID must match/);
    } finally {
      if (originalGetuid) {
        Object.defineProperty(process, "getuid", {
          configurable: true,
          value: originalGetuid,
        });
      } else {
        delete (process as { getuid?: () => number }).getuid;
      }
    }
  });

  itUnix("rejects symlink config files", async () => {
    const base = await makeTempDir("symlink-config");
    const layout = await makeValidLayout(base);
    const link = path.join(base, "linked-config.json");
    await fs.symlink(layout.configPath, link);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadAndValidateConfig } = await import("../scripts/periodic-scanner/config.mjs");
    expect(() => loadAndValidateConfig(link)).toThrow(/must not be a symlink/);
  });
});

describe("M-10f periodic scanner launcher", () => {
  it("parses launcher args strictly", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseLauncherArgs } = await import("../scripts/periodic-scanner/launcher.mjs");
    const base = await makeTempDir("args");
    const configPath = path.join(base, "config.json");
    await writeJson(configPath, {});

    expect(() => parseLauncherArgs([])).toThrow(/Missing required option/);
    expect(() => parseLauncherArgs(["--config"])).toThrow(/Missing value/);
    expect(() => parseLauncherArgs(["--config", "relative"])).toThrow(/must be absolute/);
    expect(() => parseLauncherArgs(["--repo-key", "bookshelf"])).toThrow(/Unsupported option/);
    expect(() => parseLauncherArgs(["positional"])).toThrow(/Unexpected positional/);
    expect(parseLauncherArgs(["--config", configPath])).toEqual({ configPath });
  });

  it("runs scanner once with safe env and propagates exit codes", async () => {
    const base = await makeTempDir("launcher");
    const layout = await makeValidLayout(base);
    const calls: Array<Record<string, unknown>> = [];

    const spawnSyncImpl = (
      command: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number; shell?: boolean },
    ) => {
      calls.push({
        command,
        args,
        env: options.env,
        maxBuffer: options.maxBuffer,
        timeout: options.timeout,
        shell: options.shell,
      });
      return {
        status: 0,
        stdout: `${JSON.stringify(sampleScannerResult())}\n`,
        stderr: "",
        error: undefined,
      };
    };

    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runPeriodicScan } = await import("../scripts/periodic-scanner/launcher.mjs");
    const outcome = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: {
        HOME: layout.home,
        PATH: layout.binDir,
      },
      spawnSyncImpl: spawnSyncImpl as unknown as typeof spawnSync,
      now: () => new Date("2026-07-27T12:00:00.000Z"),
      kitRoot: root,
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.logRecord?.result).toBe("no-candidate");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.shell).toBe(false);
    expect(calls[0]?.maxBuffer).toBe(256_000);
    expect(calls[0]?.timeout).toBe(15 * 60 * 1000);
    expect(calls[0]?.args).toEqual([
      path.join(root, "scripts", "issue-scanner.mjs"),
      "--repo-key",
      "bookshelf",
    ]);
    expect(calls[0]?.env).toMatchObject({
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: layout.repoMapFile,
      AGENT_KIT_ALLOWED_REPOS: layout.repo,
      AGENT_KIT_WORKTREE_ROOT: layout.worktreeRoot,
      AGENT_KIT_STATE_ROOT: layout.stateRoot,
    });

    const logPath = path.join(layout.stateRoot, "logs", "bookshelf-scanner.jsonl");
    const logText = await fs.readFile(logPath, "utf8");
    expect(logText.trim().split("\n")).toHaveLength(1);
    expect(logText).not.toContain(layout.repo);
    expect(logText).not.toContain("token");
  });

  it("rejects invalid scanner JSON and oversized output", async () => {
    const base = await makeTempDir("launcher-invalid");
    const layout = await makeValidLayout(base);

    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runPeriodicScan } = await import("../scripts/periodic-scanner/launcher.mjs");

    const invalidJson = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      spawnSyncImpl: (() => ({
        status: 9,
        stdout: "not-json",
        stderr: "stderr-present",
        error: undefined,
      })) as unknown as typeof spawnSync,
      kitRoot: root,
    });
    expect(invalidJson.exitCode).toBe(4);
    expect(invalidJson.logRecord?.stderrPresent).toBe(true);

    const unknownField = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      spawnSyncImpl: (() => ({
        status: 0,
        stdout: `${JSON.stringify({ ...sampleScannerResult(), extra: true })}\n`,
        stderr: "",
        error: undefined,
      })) as unknown as typeof spawnSync,
      kitRoot: root,
    });
    expect(unknownField.exitCode).toBe(4);

    const blocked = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      spawnSyncImpl: (() => ({
        status: 11,
        stdout: `${JSON.stringify(
          sampleScannerResult({
            candidateFound: true,
            candidateIssueNumber: 9,
            claimState: "blocked",
            reasonCode: "global-execution-lock-conflict",
          }),
        )}\n`,
        stderr: "",
        error: undefined,
      })) as unknown as typeof spawnSync,
      kitRoot: root,
    });
    expect(blocked.exitCode).toBe(11);
    expect(blocked.logRecord?.result).toBe("blocked");

    const analyzed = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      spawnSyncImpl: (() => ({
        status: 0,
        stdout: `${JSON.stringify(
          sampleScannerResult({
            candidateFound: true,
            candidateIssueNumber: 9,
            claimState: "analyzed",
            reasonCode: "issue-analyzed",
            bridgeInvoked: true,
            bridgeExitCode: 0,
          }),
        )}\n`,
        stderr: "",
        error: undefined,
      })) as unknown as typeof spawnSync,
      kitRoot: root,
    });
    expect(analyzed.exitCode).toBe(0);
    expect(analyzed.logRecord?.result).toBe("analyzed");

    const spawnError = runPeriodicScan({
      skipKitPreflight: true,
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      spawnSyncImpl: (() => ({
        status: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("maxbuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
      })) as unknown as typeof spawnSync,
      kitRoot: root,
    });
    expect(spawnError.exitCode).toBe(4);
  });
});

describe("M-10f periodic scanner logs", () => {
  it("appends one safe record and rotates at 1 MiB", async () => {
    const base = await makeTempDir("logs");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { appendSafeLogRecord, scannerLogPath, assertLogRecord } = await import("../scripts/periodic-scanner/log.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { LOG_MAX_BYTES } = await import("../scripts/periodic-scanner/constants.mjs");

    const record = {
      schemaVersion: 1,
      timestamp: "2026-07-27T12:00:00.000Z",
      repoKey: "bookshelf",
      launcherExitCode: 0,
      scannerExitCode: 0,
      candidateFound: false,
      candidateIssueNumber: null,
      reasonCode: "no-eligible-issue",
      issueStateTransition: "none",
      bridgeInvoked: false,
      bridgeExitCode: null,
      claimState: null,
      result: "no-candidate",
      stderrPresent: false,
    };

    appendSafeLogRecord({ stateRoot: layout.stateRoot, record });
    const logPath = scannerLogPath(layout.stateRoot);
    const first = await fs.readFile(logPath, "utf8");
    expect(first.trim()).toBe(JSON.stringify(record));
    expect(() => assertLogRecord({ ...record, secret: "nope" })).toThrow(/Unknown log field/);

    const padding = "x".repeat(LOG_MAX_BYTES);
    await fs.writeFile(logPath, padding, "utf8");
    appendSafeLogRecord({ stateRoot: layout.stateRoot, record });
    expect(await fs.stat(`${logPath}.1`).then(() => true).catch(() => false)).toBe(true);

    for (let generation = 1; generation <= 5; generation += 1) {
      await fs.writeFile(logPath, padding, "utf8");
      appendSafeLogRecord({ stateRoot: layout.stateRoot, record });
    }
    expect(await fs.stat(`${logPath}.5`).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(`${logPath}.6`).then(() => true).catch(() => false)).toBe(false);
  });

  itUnix("rejects symlink logs and non-regular files", async () => {
    const base = await makeTempDir("log-symlink");
    const layout = await makeValidLayout(base);
    const logPath = path.join(layout.stateRoot, "logs", "bookshelf-scanner.jsonl");
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.writeFile(path.join(base, "real-log"), '{"schemaVersion":1}\n');
    await fs.symlink(path.join(base, "real-log"), logPath);

    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { appendSafeLogRecord } = await import("../scripts/periodic-scanner/log.mjs");
    expect(() =>
      appendSafeLogRecord({
        stateRoot: layout.stateRoot,
        record: {
          schemaVersion: 1,
          timestamp: "2026-07-27T12:00:00.000Z",
          repoKey: "bookshelf",
          launcherExitCode: 0,
          scannerExitCode: 0,
          candidateFound: false,
          candidateIssueNumber: null,
          reasonCode: "no-eligible-issue",
          issueStateTransition: "none",
          bridgeInvoked: false,
          bridgeExitCode: null,
          claimState: null,
          result: "no-candidate",
          stderrPresent: false,
        },
      }),
    ).toThrow(/must not be a symlink/);
  });
});

describe("M-10f periodic scanner installer", () => {
  it("defaults to dry-run and emits safe JSON without absolute paths", async () => {
    const base = await makeTempDir("installer");
    const layout = await makeValidLayout(base);
    const home = path.join(base, "installer-home");
    await fs.mkdir(home, { recursive: true });

    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "install-periodic-issue-scanner.mjs"), "--repo-key", "bookshelf"],
      {
        cwd: root,
        encoding: "utf8",
        shell: false,
        env: {
          ...process.env,
          NODE_ENV: "test",
          AGENT_KIT_PERIODIC_SCANNER_HOME_FOR_TEST: home,
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: layout.repoMapFile,
          AGENT_KIT_ALLOWED_REPOS: layout.repo,
          AGENT_KIT_WORKTREE_ROOT: layout.worktreeRoot,
          AGENT_KIT_STATE_ROOT: layout.stateRoot,
          PATH: `${layout.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        },
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).not.toMatch(/\/Users\/|\/tmp\/|\/var\/folders\//);
    const payload = JSON.parse(result.stdout.trim());
    expect(payload.dryRun).toBe(true);
    expect(payload.launchctlInvoked).toBe(false);
    expect(payload.repoKey).toBe("bookshelf");
    expect(payload.startInterval).toBe(300);
    expect(typeof payload.configWouldChange).toBe("boolean");
    expect(typeof payload.plistWouldChange).toBe("boolean");
  });

  it("rejects unknown options, duplicate flags, and non-bookshelf repo keys", async () => {
    const script = path.join(root, "scripts", "install-periodic-issue-scanner.mjs");
    const env = { ...process.env, NODE_ENV: "test" };

    expect(spawnSync(process.execPath, [script, "--model", "x"], { encoding: "utf8", shell: false, env }).status).toBe(
      2,
    );
    expect(
      spawnSync(process.execPath, [script, "--repo-key", "bookshelf", "--apply", "--apply"], {
        encoding: "utf8",
        shell: false,
        env,
      }).status,
    ).toBe(2);
    expect(spawnSync(process.execPath, [script, "--repo-key", "other"], { encoding: "utf8", shell: false, env }).status).toBe(
      2,
    );
  });

  it("writes config and plist on apply with idempotent behavior", async () => {
    const base = await makeTempDir("installer-apply");
    const layout = await makeValidLayout(base);
    const home = path.join(base, "installer-home");
    await fs.mkdir(home, { recursive: true });
    const env = {
      ...process.env,
      NODE_ENV: "test",
      AGENT_KIT_PERIODIC_SCANNER_HOME_FOR_TEST: home,
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: layout.repoMapFile,
      AGENT_KIT_ALLOWED_REPOS: layout.repo,
      AGENT_KIT_WORKTREE_ROOT: layout.worktreeRoot,
      AGENT_KIT_STATE_ROOT: layout.stateRoot,
      PATH: `${layout.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    const script = path.join(root, "scripts", "install-periodic-issue-scanner.mjs");

    const first = spawnSync(process.execPath, [script, "--repo-key", "bookshelf", "--apply"], {
      encoding: "utf8",
      shell: false,
      env,
    });
    expect(first.status).toBe(0);
    const firstPayload = JSON.parse(first.stdout.trim());
    expect(firstPayload.dryRun).toBe(false);
    expect(firstPayload.configChanged).toBe(true);
    expect(firstPayload.plistChanged).toBe(true);

    const configPath = path.join(home, ".config/koki-agent-kit/bookshelf-scanner.json");
    const plistPath = path.join(home, "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist");
    const configMode = (await fs.stat(configPath)).mode & 0o777;
    expect(configMode & 0o022).toBe(0);
    expect((configMode & 0o600) === 0o600).toBe(true);

    const plist = await fs.readFile(plistPath, "utf8");
    expect(plist).toContain("<key>StartInterval</key>");
    expect(plist).toContain("<integer>300</integer>");
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(plist).toContain("/dev/null");
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).not.toContain("AGENT_KIT_STATE_ROOT");
    expect(plist).not.toContain("AGENT_KIT_OPENCLAW_REPO_MAP_FILE");
    expect(plist).not.toContain("kickstart");
    expect(firstPayload.launchctlInvoked).toBe(false);

    const second = spawnSync(process.execPath, [script, "--repo-key", "bookshelf", "--apply"], {
      encoding: "utf8",
      shell: false,
      env,
    });
    const secondPayload = JSON.parse(second.stdout.trim());
    expect(secondPayload.configChanged).toBe(false);
    expect(secondPayload.plistChanged).toBe(false);
  });
});

describe("M-10f periodic scanner plist/path helpers", () => {
  it("builds fixed PATH from command parents and safe bases", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { buildFixedSafePath, resolveCommandAbsolute } = await import("../scripts/periodic-scanner/path-env.mjs");
    const base = await makeTempDir("path");
    const binDir = path.join(base, "bin");
    await fs.mkdir(binDir, { recursive: true });
    await writeExecutable(binDir, "git", "#!/bin/sh\nexit 0\n");
    const env = { PATH: binDir, HOME: path.join(base, "home") };
    const gitPath = resolveCommandAbsolute("git", env);
    const pathEnv = buildFixedSafePath({
      home: env.HOME,
      commandPaths: { git: gitPath, node: gitPath, gh: gitPath, codex: gitPath },
    });
    expect(pathEnv.split(path.delimiter)).toContain(binDir);
    expect(pathEnv).toContain("/usr/bin");
  });
});

describe("M-10f agent-kit runtime preflight", () => {
  function fakeExecTextFactory(state: {
    branch?: string;
    dirty?: string;
    origin?: string;
    aheadBehind?: string;
    defaultBranch?: string;
  }) {
    return (command: string, args: string[]) => {
      if (command !== "git") throw new Error(`unexpected command ${command}`);
      const key = args.join(" ");
      if (key === "rev-parse --is-inside-work-tree") return "true";
      if (key === "remote get-url origin") return state.origin ?? "https://github.com/kyamada1928/koki-agent-kit.git";
      if (key === "status --porcelain") return state.dirty ?? "";
      if (key === "branch --show-current") return state.branch ?? "main";
      if (key === "remote show origin") return `HEAD branch: ${state.defaultBranch ?? "main"}`;
      if (key.startsWith("rev-parse --verify origin/")) return "abc123";
      if (key.startsWith("rev-list --left-right --count")) return state.aheadBehind ?? "0\t0";
      throw new Error(`unexpected git args ${key}`);
    };
  }

  it("starts scanner when kit preflight passes and skips scanner on failures", async () => {
    const base = await makeTempDir("preflight");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runPeriodicScan } = await import("../scripts/periodic-scanner/launcher.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { assertAgentKitRuntimeReady } = await import("../scripts/periodic-scanner/kit-preflight.mjs");

    expect(
      assertAgentKitRuntimeReady(layout.home, {
        execText: fakeExecTextFactory({}),
      }),
    ).toMatchObject({ ahead: 0, behind: 0, currentBranch: "main" });

    const calls: unknown[] = [];
    const ok = runPeriodicScan({
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      kitRoot: root,
      execText: fakeExecTextFactory({}),
      spawnSyncImpl: ((() => {
        calls.push(1);
        return {
          status: 0,
          stdout: `${JSON.stringify(sampleScannerResult())}\n`,
          stderr: "",
          error: undefined,
        };
      }) as unknown) as typeof spawnSync,
    });
    expect(ok.exitCode).toBe(0);
    expect(calls).toHaveLength(1);

    // After the GitHub rename, a checkout whose origin uses the new name passes the same preflight.
    const renamed = runPeriodicScan({
      configPath: layout.configPath,
      env: { HOME: layout.home, PATH: layout.binDir },
      kitRoot: root,
      execText: fakeExecTextFactory({ origin: "https://github.com/kyamada1928/loop-agent-kit.git" }),
      spawnSyncImpl: ((() => ({
        status: 0,
        stdout: `${JSON.stringify(sampleScannerResult())}\n`,
        stderr: "",
        error: undefined,
      })) as unknown) as typeof spawnSync,
    });
    expect(renamed.exitCode).toBe(0);

    const cases = [
      { dirty: " M README.md", reason: "agent-kit-repository-dirty" },
      { branch: "feature/m10f-periodic-issue-scanner", reason: "agent-kit-default-branch-mismatch" },
      { aheadBehind: "0\t1", reason: "agent-kit-ahead" },
      { aheadBehind: "2\t0", reason: "agent-kit-behind" },
      { origin: "https://github.com/other/other.git", reason: "agent-kit-origin-mismatch" },
    ] as const;

    for (const testCase of cases) {
      const callsForCase: unknown[] = [];
      const outcome = runPeriodicScan({
        configPath: layout.configPath,
        env: { HOME: layout.home, PATH: layout.binDir },
        kitRoot: root,
        execText: fakeExecTextFactory(testCase),
        spawnSyncImpl: ((() => {
          callsForCase.push(1);
          return { status: 0, stdout: "", stderr: "", error: undefined };
        }) as unknown) as typeof spawnSync,
      });
      expect(outcome.exitCode).toBe(5);
      expect(outcome.logRecord?.reasonCode).toBe(testCase.reason);
      expect(callsForCase).toHaveLength(0);
      const logText = await fs.readFile(path.join(layout.stateRoot, "logs", "bookshelf-scanner.jsonl"), "utf8");
      expect(logText).not.toContain(layout.home);
      expect(logText).not.toMatch(/\/Users\/|\/var\/folders\//);
    }
  });
});

describe("M-10f installer partial apply", () => {
  it("reports partialApply when second rename fails after first success", async () => {
    const base = await makeTempDir("partial");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { applyPeriodicScannerInstall } = await import("../scripts/install-periodic-issue-scanner.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { commitAtomicFileWrite } = await import("../scripts/periodic-scanner/config.mjs");

    const configPath = path.join(layout.home, ".config/koki-agent-kit/bookshelf-scanner.json");
    const plistPath = path.join(layout.home, "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist");
    let commits = 0;
    const result = applyPeriodicScannerInstall(
      {
        configPath,
        plistPath,
        config: layout.config,
        plistContents: "<plist />\n",
        dryRun: false,
      },
      {
        commitAtomicFileWrite: (targetPath: string, contents: string, finalMode: number, tempPrefix: string) => {
          commits += 1;
          if (commits === 2) {
            throw new Error("simulated rename failure");
          }
          return commitAtomicFileWrite(targetPath, contents, finalMode, tempPrefix);
        },
      },
    );
    expect(result.partialApply).toBe(true);
    expect(result.configApplied).toBe(true);
    expect(result.plistApplied).toBe(false);
    expect(result.launchctlInvoked).toBe(false);
    expect(result.exitCode).toBe(6);
    expect(await fs.stat(configPath).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(plistPath).then(() => true).catch(() => false)).toBe(false);
  });

  it("leaves both files unchanged when planning rejects before writes", async () => {
    const base = await makeTempDir("partial-plan");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { applyPeriodicScannerInstall } = await import("../scripts/install-periodic-issue-scanner.mjs");
    const configPath = path.join(layout.home, ".config/koki-agent-kit/bookshelf-scanner.json");
    const plistPath = path.join(layout.home, "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const original = '{"schemaVersion":1}\n';
    await fs.writeFile(configPath, original, { mode: 0o600 });
    await fs.chmod(configPath, 0o600);

    expect(() =>
      applyPeriodicScannerInstall({
        configPath,
        plistPath,
        config: layout.config,
        plistContents: "<plist />\n",
        dryRun: false,
      }),
    ).toThrow(/Refusing to overwrite|mode must be|invalid/);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    expect(await fs.stat(plistPath).then(() => true).catch(() => false)).toBe(false);
  });

  it("does not write plist when config commit fails first", async () => {
    const base = await makeTempDir("partial-config-fail");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { applyPeriodicScannerInstall } = await import("../scripts/install-periodic-issue-scanner.mjs");
    const configPath = path.join(layout.home, ".config/koki-agent-kit/bookshelf-scanner.json");
    const plistPath = path.join(layout.home, "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist");
    const result = applyPeriodicScannerInstall(
      {
        configPath,
        plistPath,
        config: layout.config,
        plistContents: "<plist />\n",
        dryRun: false,
      },
      {
        commitAtomicFileWrite: () => {
          throw new Error("simulated config commit failure");
        },
      },
    );
    expect(result.partialApply).toBe(false);
    expect(result.configApplied).toBe(false);
    expect(result.plistApplied).toBe(false);
    expect(result.launchctlInvoked).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(await fs.stat(configPath).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.stat(plistPath).then(() => true).catch(() => false)).toBe(false);
  });

  it("commitAtomicFileWrite stages owner-only temp then renames without leftover temps", async () => {
    const base = await makeTempDir("atomic-write");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { commitAtomicFileWrite } = await import("../scripts/periodic-scanner/config.mjs");
    const target = path.join(base, "out", "file.json");
    commitAtomicFileWrite(target, '{"ok":true}\n', 0o600, "atomic-test");
    expect(await fs.readFile(target, "utf8")).toBe('{"ok":true}\n');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    const leftovers = (await fs.readdir(path.dirname(target))).filter((name) => name.includes(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

describe("M-10f LaunchAgent contract", () => {
  it("builds plist with StartInterval 300 and KeepAlive/RunAtLoad false", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { buildPlistXml } = await import("../scripts/periodic-scanner/plist.mjs");
    const xml = buildPlistXml({
      nodePath: "/usr/bin/node",
      launcherPath: "/repo/scripts/periodic-issue-scan.mjs",
      configPath: "/cfg/bookshelf-scanner.json",
      home: "/home/user",
      pathEnv: "/usr/bin:/bin",
    });
    expect(xml).toContain("<key>StartInterval</key>");
    expect(xml).toContain("<integer>300</integer>");
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(xml).not.toContain("kickstart");
    expect(xml).not.toMatch(/launchctl\s+kickstart\s+-k/);
    expect(xml).not.toMatch(/kickstart\s+-k/);
  });

  it("does not generate or recommend launchctl kickstart -k in runtime scripts", async () => {
    const files = [
      "scripts/install-periodic-issue-scanner.mjs",
      "scripts/periodic-issue-scan.mjs",
      "scripts/periodic-scanner/plist.mjs",
      "scripts/periodic-scanner/launcher.mjs",
      "scripts/periodic-scanner/config.mjs",
    ];
    for (const relative of files) {
      const source = await fs.readFile(path.join(root, relative), "utf8");
      expect(source).not.toMatch(/launchctl\s+kickstart\s+-k/);
      expect(source).not.toMatch(/kickstart\s+-k/);
    }
  });
});

describe("M-10f log append hardening", () => {
  it("rejects oversized records and non-regular log paths", async () => {
    const base = await makeTempDir("log-hard");
    const layout = await makeValidLayout(base);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { appendSafeLogRecord, serializeLogRecord } = await import("../scripts/periodic-scanner/log.mjs");

    const record = {
      schemaVersion: 1,
      timestamp: "2026-07-27T12:00:00.000Z",
      repoKey: "bookshelf",
      launcherExitCode: 0,
      scannerExitCode: 0,
      candidateFound: false,
      candidateIssueNumber: null,
      reasonCode: "no-eligible-issue",
      issueStateTransition: "none",
      bridgeInvoked: false,
      bridgeExitCode: null,
      claimState: null,
      result: "no-candidate",
      stderrPresent: false,
    };
    const line = serializeLogRecord(record);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim().includes("\n")).toBe(false);

    expect(() =>
      appendSafeLogRecord({
        stateRoot: layout.stateRoot,
        record: { ...record, reasonCode: "x".repeat(20_000) },
      }),
    ).toThrow(/maximum size|newlines|absolute path/);

    const logPath = path.join(layout.stateRoot, "logs", "bookshelf-scanner.jsonl");
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.mkdir(logPath);
    expect(() => appendSafeLogRecord({ stateRoot: layout.stateRoot, record })).toThrow(/regular file/);
  });

  it("uses a single appendFileSync write per JSONL record", async () => {
    const source = await fs.readFile(path.join(root, "scripts/periodic-scanner/log.mjs"), "utf8");
    const appendCalls = source.match(/appendFileSync\(/g) ?? [];
    expect(appendCalls).toHaveLength(1);
    expect(source).toContain("fs.appendFileSync(logPath, line");
    expect(source).not.toContain("writeFileSync(logPath");
  });
});
