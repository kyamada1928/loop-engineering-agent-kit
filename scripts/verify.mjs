import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const verifyCommands = [
  { command: "npm", args: ["run", "lint"] },
  { command: "npm", args: ["run", "typecheck"] },
  { command: "npm", args: ["test"] },
  { command: "npm", args: ["run", "build"] },
  { command: "npm", args: ["run", "test:smoke"] },
  { command: "git", args: ["diff", "--check"] },
];

export function runVerify({ spawnSync: spawn = spawnSync, argv = process.argv } = {}) {
  if (argv.length > 2) {
    console.error("npm run verify does not accept additional commands or arguments.");
    return 2;
  }

  for (const { command, args } of verifyCommands) {
    console.log(`\n[verify] ${command} ${args.join(" ")}`);
    const result = spawn(command, args, {
      cwd: root,
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });

    if (result.error) {
      console.error(`[verify] failed to start: ${result.error.message}`);
      return 1;
    }

    if (result.status !== 0) {
      return typeof result.status === "number" ? result.status : 1;
    }
  }

  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = runVerify();
}
