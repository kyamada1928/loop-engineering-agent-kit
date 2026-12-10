#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { inspectWriteAheadReceipt, recoverWriteAheadReceipt } from "./reconciler.mjs";

function parseArgs(argv) {
  const args = { stateRoot: null, apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--state-root") args.stateRoot = argv[++index] ?? null;
    else if (argv[index] === "--apply") args.apply = true;
    else if (argv[index] === "--help") args.help = true;
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  if (!args.help && (!args.stateRoot || !path.isAbsolute(args.stateRoot))) throw new Error("--state-root must be an absolute path");
  return args;
}

function collectReceipts(root) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  const visit = (directory) => {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Receipt directory must be a trusted directory");
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Receipt tree must not contain symlinks");
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(file);
    }
  };
  visit(root);
  return files.sort();
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write("Usage: node scripts/terminal-state-reconciler/recover-receipts.mjs --state-root ABSOLUTE_PATH [--apply]\nDefault is dry-run; --apply only finalizes write-ahead receipts from exact artifact hashes.\n");
    return 0;
  }
  const root = path.join(args.stateRoot, "recovery-ledger", "terminal-state-reconciliation");
  const results = [];
  for (const receiptPath of collectReceipts(root)) {
    let inspected;
    try { inspected = inspectWriteAheadReceipt(receiptPath, args.stateRoot); }
    catch { results.push({ receipt: receiptPath, result: "UNREADABLE" }); continue; }
    if (inspected.result === "NOT_RECOVERABLE") continue;
    const result = args.apply ? recoverWriteAheadReceipt({ receiptPath, stateRoot: args.stateRoot }) : inspected;
    results.push({ receipt: receiptPath, result: result.result });
  }
  process.stdout.write(`${JSON.stringify({ mode: args.apply ? "apply" : "dry-run", results }, null, 2)}\n`);
  return results.some((entry) => ["UNREADABLE", "INDETERMINATE", "LOCKED", "NOT_RECOVERABLE"].includes(entry.result)) ? 1 : 0;
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
