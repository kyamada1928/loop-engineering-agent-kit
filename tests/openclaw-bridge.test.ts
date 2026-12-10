import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridgeScript = path.join(root, "scripts", "openclaw-codex-run.mjs");
const installerScript = path.join(root, "scripts", "install-openclaw-agent-kit.mjs");
const skillPath = path.join(root, "integrations", "openclaw", "skills", "agent-kit-issue-readonly", "SKILL.md");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-openclaw-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function makeRepo(base: string, name = "repo"): Promise<string> {
  const repo = path.join(base, name);
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  return repo;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function runBridge(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [bridgeScript, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    env: { ...process.env, ...env },
  });
}

describe("OpenClaw repo map", () => {
  it("rejects missing and relative map configuration", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");

    expect(() => resolveRepoFromMap("bookshelf", {})).toThrow("AGENT_KIT_OPENCLAW_REPO_MAP_FILE is required");
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: "relative.json" })).toThrow(
      "must be absolute",
    );
  });

  it("rejects nonexistent, symlinked, invalid JSON, unknown version, and unknown fields", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");
    const base = await makeTempDir("map-invalid");
    const missing = path.join(base, "missing.json");
    const target = path.join(base, "target.json");
    const link = path.join(base, "link.json");
    await fs.writeFile(target, "{}");
    await fs.symlink(target, link);

    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: missing })).toThrow("does not exist");
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: link })).toThrow("must not be a symlink");
    await fs.writeFile(target, "{");
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target })).toThrow("invalid JSON");
    await writeJson(target, { schemaVersion: 2, repositories: {} });
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target })).toThrow(
      "schemaVersion must be 1",
    );
    await writeJson(target, { schemaVersion: 1, repositories: {}, extra: true });
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target })).toThrow(
      "Unknown repo map field",
    );
  });

  it("rejects invalid keys, missing keys, relative repo paths, and repos outside AGENT_KIT_ALLOWED_REPOS", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");
    const base = await makeTempDir("map-repos");
    const repo = await makeRepo(base);
    const map = path.join(base, "repos.json");

    await writeJson(map, { schemaVersion: 1, repositories: { "Bad_Key": repo } });
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: repo })).toThrow(
      "Invalid repository key",
    );
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });
    expect(() => resolveRepoFromMap("missing", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: repo })).toThrow(
      "Repository key is not configured",
    );
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: "relative" } });
    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: repo })).toThrow(
      "Repository path must be absolute",
    );
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });
    await fs.mkdir(path.join(base, "other"));
    expect(() =>
      resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: path.join(base, "other") }),
    ).toThrow("Repository is not allowlisted");
  });

  it("rejects duplicate repository keys before resolving a repo", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");
    const base = await makeTempDir("map-dupes");
    const repo = await makeRepo(base);
    const map = path.join(base, "repos.json");
    await fs.writeFile(
      map,
      `{
        "schemaVersion": 1,
        "repositories": {
          "bookshelf": "${repo}",
          "bookshelf": "${repo}"
        }
      }`,
    );

    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: repo })).toThrow(
      "Duplicate repository key",
    );
  });

  it("resolves an allowlisted repository by lowercase slug", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");
    const base = await makeTempDir("map-ok");
    const repo = await makeRepo(base);
    const map = path.join(base, "repos.json");
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });

    expect(resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, AGENT_KIT_ALLOWED_REPOS: repo })).toBe(
      await fs.realpath(repo),
    );
  });
});

describe("OpenClaw bridge", () => {
  it("converts repo key and issue number into the fixed isolated runner arguments", async () => {
    const base = await makeTempDir("bridge");
    const repo = await makeRepo(base);
    const map = path.join(base, "repos.json");
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });

    const result = runBridge(["--repo-key", "bookshelf", "--issue", "123", "--dry-run"], {
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_OPENCLAW_BRIDGE_TEST_MODE: "1",
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const planned = JSON.parse(result.stdout) as { args: string[]; shell: boolean };
    expect(planned.shell).toBe(false);
    expect(planned.args).toEqual([
      path.join(root, "scripts", "codex-run.mjs"),
      "issue-readonly-isolated",
      "--repo",
      await fs.realpath(repo),
      "--issue",
      "123",
      "--dry-run",
    ]);
  });

  it("rejects invalid issue numbers, shell metacharacter keys, unknown arguments, and arbitrary prompts", () => {
    expect(runBridge(["--repo-key", "bookshelf", "--issue", "0"]).status).toBe(64);
    expect(runBridge(["--repo-key", "book;shelf", "--issue", "1"]).status).toBe(64);
    expect(runBridge(["--repo-key", "bookshelf", "--issue", "1", "--model", "x"]).status).toBe(64);
    expect(runBridge(["--repo-key", "bookshelf", "--issue", "1", "--prompt", "fix"]).status).toBe(64);
  });

  it("propagates runner exit codes and signal exits", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { toBridgeExitCode } = await import("../scripts/openclaw/bridge.mjs");

    expect(toBridgeExitCode({ status: 42, signal: null })).toBe(42);
    expect(toBridgeExitCode({ status: null, signal: "SIGTERM" })).toBe(143);
  });

  it("does not use shell:true or direct Codex execution", async () => {
    const source = await fs.readFile(bridgeScript, "utf8");
    expect(source).toContain("shell: false");
    expect(source).not.toContain("shell: true");
    expect(source).not.toContain("spawn(\"codex\"");
    expect(source).not.toContain("spawnSync(\"codex\"");
  });
});

describe("OpenClaw skill, installer, and approval template", () => {
  it("defines OpenClaw 2026.3.2-compatible frontmatter and avoids generic exec instructions", async () => {
    const skill = await fs.readFile(skillPath, "utf8");
    expect(skill).toContain("name: agent-kit-issue-readonly");
    expect(skill).toContain("user-invocable: true");
    expect(skill).toContain('"requires": { "bins": ["agent-kit-openclaw-run"] }');
    expect(skill).toContain("metadata:");
    expect(skill).toContain('"openclaw"');
    expect(skill).not.toContain("requires:\n  executables:");
    expect(skill).not.toContain('"executables"');
    expect(skill).not.toContain("argPattern");
    expect(skill).not.toContain("tools.exec.mode");
    expect(skill).toContain("yieldMs");
    expect(skill).toContain("Omit `host`");
    expect(skill).toContain('tools.alsoAllow: ["exec"]');
    expect(skill).toContain("agent-kit-openclaw-run");
    expect(skill).toContain("Do not execute bash, zsh, sh, node, npm, or npx directly");
    expect(skill).not.toContain("--recover-stale-lock");
    const commandBlocks = [...skill.matchAll(/```(?:text|json)?\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(commandBlocks.join("\n")).toContain("agent-kit-openclaw-run");
    expect(commandBlocks.join("\n")).not.toMatch(/^\s*(?:bash|zsh|sh|node|npm|npx)\b/m);
  });

  it("docs and installer describe alsoAllow plus dual-path approvals without unsupported live knobs", async () => {
    const docs = await fs.readFile(path.join(root, "docs", "OPENCLAW_INTEGRATION.md"), "utf8");
    const security = await fs.readFile(path.join(root, "docs", "SECURITY.md"), "utf8");
    const installer = await fs.readFile(installerScript, "utf8");

    expect(docs).toContain('alsoAllow: ["exec"]');
    expect(docs).toContain('pathPrepend: ["~/.local/bin"]');
    expect(docs).toContain('host: "gateway"');
    expect(docs).toContain("~/.local/bin/agent-kit-openclaw-run");
    expect(docs).toContain("requires.bins");
    expect(docs).not.toMatch(/\n\s+allow:\s*\["exec"\]/);
    expect(docs).toContain("are not applied by the installer");
    expect(docs).not.toMatch(/config set tools\.exec\.mode/);
    expect(docs).not.toMatch(/config set .*exec-policy/);
    expect(security).toContain("tools.alsoAllow");
    expect(security).toContain("~/.local/bin/agent-kit-openclaw-run");
    expect(security).toContain("実体path");
    expect(installer).toContain("tools.alsoAllow=[exec]");
    expect(installer).toContain("not tools.allow");
    expect(installer).toContain("~/.local/bin/agent-kit-openclaw-run symlink");
    expect(installer).not.toContain("tools.exec.mode");
    expect(installer).not.toContain("openclaw exec-policy");
  });

  it("installer defaults to dry-run and does not modify the filesystem without --apply", async () => {
    const base = await makeTempDir("install-dry");
    const dest = path.join(base, "workspace");
    const localBin = path.join(base, "local-bin");
    const result = spawnSync(process.execPath, [installerScript], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("mode=dry-run");
    expect(result.stdout).toContain("bridgeLocalBin=");
    expect(result.stdout).toContain("pathEligibility=");
    expect(result.stdout).toContain("approvalsTargetPath=");
    expect(result.stdout).toContain("approvalsNote=");
    expect(result.stdout).toContain("~/.local/bin/agent-kit-openclaw-run symlink");
    expect(result.stdout).toContain("tools.alsoAllow=[exec]");
    expect(result.stdout).toContain("not tools.allow");
    expect(result.stdout).toContain("gatewayRestartRequired=");
    expect(result.stdout).not.toContain("tools.exec.mode");
    expect(result.stdout).not.toContain("openclaw exec-policy");
    expect(result.stdout).not.toMatch(/OPENAI_API_KEY|token=|oauth=/i);
    await expect(fs.stat(dest)).rejects.toThrow();
    await expect(fs.stat(localBin)).rejects.toThrow();
  });

  it("installer rejects traversal and refuses to overwrite unmanaged different skills", async () => {
    const base = await makeTempDir("install-safe");
    const dest = path.join(base, "workspace");
    const localBin = path.join(base, "local-bin");
    await fs.mkdir(path.join(dest, "skills", "agent-kit-issue-readonly"), { recursive: true });
    await fs.writeFile(path.join(dest, "skills", "agent-kit-issue-readonly", "SKILL.md"), "different");

    const overwrite = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });
    expect(overwrite.status).toBe(1);
    expect(overwrite.stderr).toContain("not managed");

    const traversal = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: `${base}/../escape`,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });
    expect(traversal.status).toBe(1);
    expect(traversal.stderr).toContain("must not contain path traversal");
  });

  it("installer atomically installs the skill and local-bin symlink without changing live approvals", async () => {
    const base = await makeTempDir("install-ok");
    const dest = path.join(base, "workspace");
    const localBin = path.join(base, "local-bin");
    const result = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("approvalsChanged=false");
    await expect(fs.stat(path.join(dest, "skills", "agent-kit-issue-readonly", "SKILL.md"))).resolves.toBeDefined();
    const link = path.join(localBin, "agent-kit-openclaw-run");
    const linkTarget = await fs.readlink(link);
    expect(path.resolve(linkTarget)).toBe(path.join(root, "bin", "agent-kit-openclaw-run"));
    await expect(fs.stat(path.join(dest, "approvals.json"))).rejects.toThrow();
  });

  it("installer updates a managed skill and refuses abnormal local-bin files or foreign symlinks", async () => {
    const base = await makeTempDir("install-update");
    const dest = path.join(base, "workspace");
    const localBin = path.join(base, "local-bin");
    await fs.mkdir(path.join(dest, "skills", "agent-kit-issue-readonly"), { recursive: true });
    await fs.writeFile(
      path.join(dest, "skills", "agent-kit-issue-readonly", "SKILL.md"),
      "---\nname: agent-kit-issue-readonly\ndescription: old\n---\n",
    );

    const update = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });
    expect(update.status, `${update.stdout}\n${update.stderr}`).toBe(0);
    const installed = await fs.readFile(path.join(dest, "skills", "agent-kit-issue-readonly", "SKILL.md"), "utf8");
    expect(installed).toContain('"bins": ["agent-kit-openclaw-run"]');

    await fs.mkdir(localBin, { recursive: true });
    await fs.rm(path.join(localBin, "agent-kit-openclaw-run"), { force: true });
    await fs.writeFile(path.join(localBin, "agent-kit-openclaw-run"), "not-a-symlink");
    const fileConflict = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });
    expect(fileConflict.status).toBe(1);
    expect(fileConflict.stderr).toContain("not a symlink");

    await fs.rm(path.join(localBin, "agent-kit-openclaw-run"), { force: true });
    await fs.symlink("/tmp/elsewhere", path.join(localBin, "agent-kit-openclaw-run"));
    const linkConflict = spawnSync(process.execPath, [installerScript, "--apply"], {
      cwd: root,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        OPENCLAW_WORKSPACE_DIR_FOR_TEST: dest,
        AGENT_KIT_OPENCLAW_LOCAL_BIN_FOR_TEST: localBin,
      },
    });
    expect(linkConflict.status).toBe(1);
    expect(linkConflict.stderr).toContain("points elsewhere");
  });

  it("approval template permits only the dedicated bridge and documents optional argPattern", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { buildApprovalEntry } = await import("../scripts/openclaw/policy-template.mjs");
    const entry = buildApprovalEntry("/repo/bin/agent-kit-openclaw-run");

    expect(entry.command).toBe("/repo/bin/agent-kit-openclaw-run");
    expect(entry.argPattern.startsWith("^")).toBe(true);
    expect(entry.argPattern.endsWith("$")).toBe(true);
    expect(entry.argPattern).not.toContain("--repo ");
    expect(entry.argPattern).not.toContain("--recover-stale-lock");
    expect(JSON.stringify(entry)).not.toMatch(/\b(?:node|bash|zsh|sh|npm|npx|codex)\b/);
    expect(entry.security).toBe("allowlist");
    expect(entry.ask).toBe("off");
    expect(entry.askFallback).toBe("deny");
    expect(entry.autoAllowSkills).toBe("off");
  });

  it("installer source does not emit OpenClaw 2026.3.2-unsupported live config knobs", async () => {
    const source = await fs.readFile(installerScript, "utf8");
    expect(source).not.toContain("tools.exec.mode");
    expect(source).not.toContain("openclaw exec-policy");
    expect(source).toContain("symlink-to-local-bin");
    expect(source).toContain("optionalArgPatternTemplate");
  });
});
