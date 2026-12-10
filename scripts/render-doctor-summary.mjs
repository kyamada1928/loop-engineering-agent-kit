#!/usr/bin/env node
/**
 * Render agent-kit doctor --json output into GitHub Step Summary.
 * Does not use shell grep/sed for JSON parsing.
 *
 * Usage:
 *   node scripts/render-doctor-summary.mjs \
 *     --report <path> \
 *     --exit-code <n> \
 *     --agent-kit-version <ver> \
 *     --node-version <ver> \
 *     --os <name> \
 *     [--project-type <type>] \
 *     [--summary-file <path>]
 *
 * Exit codes:
 *   0 — doctor FAIL=0 and CLI exit was 0 or 1 with ok:true
 *   1 — FAIL>=1, invalid JSON, CLI internal error (exit 2), or bad args
 */
import fs from "node:fs";
import path from "node:path";

function usage() {
  return `Usage: node render-doctor-summary.mjs --report <file> --exit-code <n> [options]`;
}

function parseArgs(argv) {
  const options = {
    report: undefined,
    exitCode: undefined,
    agentKitVersion: "unknown",
    nodeVersion: process.version,
    os: process.platform,
    projectType: "unknown",
    summaryFile: process.env.GITHUB_STEP_SUMMARY,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--report":
        options.report = next;
        i += 1;
        break;
      case "--exit-code":
        options.exitCode = next;
        i += 1;
        break;
      case "--agent-kit-version":
        options.agentKitVersion = next;
        i += 1;
        break;
      case "--node-version":
        options.nodeVersion = next;
        i += 1;
        break;
      case "--os":
        options.os = next;
        i += 1;
        break;
      case "--project-type":
        options.projectType = next;
        i += 1;
        break;
      case "--summary-file":
        options.summaryFile = next;
        i += 1;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}\n${usage()}`);
    }
  }

  if (!options.report) {
    throw new Error(`--report is required\n${usage()}`);
  }
  if (options.exitCode === undefined) {
    throw new Error(`--exit-code is required\n${usage()}`);
  }
  return options;
}

function readReport(reportPath) {
  const absolute = path.resolve(reportPath);
  let raw;
  try {
    raw = fs.readFileSync(absolute, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read doctor report: ${message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Doctor report is not valid JSON: ${message}`);
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.ok !== "boolean" ||
    !Array.isArray(parsed.findings) ||
    typeof parsed.summary !== "object" ||
    parsed.summary === null
  ) {
    throw new Error("Doctor report JSON is missing required fields (ok, findings, summary)");
  }

  const { pass, warn, fail } = parsed.summary;
  if (![pass, warn, fail].every((value) => typeof value === "number")) {
    throw new Error("Doctor report summary must include numeric pass/warn/fail");
  }

  return parsed;
}

function formatFindings(findings, severity, limit = 10) {
  const matched = findings.filter((item) => item && item.severity === severity);
  if (matched.length === 0) {
    return `_None_`;
  }
  const lines = matched.slice(0, limit).map((item) => {
    const code = typeof item.code === "string" ? item.code : "(unknown)";
    const message = typeof item.message === "string" ? item.message : "";
    const details =
      typeof item.details === "string" && item.details.trim() !== ""
        ? ` — ${item.details}`
        : "";
    return `- \`${code}\`: ${message}${details}`;
  });
  if (matched.length > limit) {
    lines.push(`- …and ${matched.length - limit} more`);
  }
  return lines.join("\n");
}

function buildMarkdown({
  report,
  exitCode,
  agentKitVersion,
  nodeVersion,
  os,
  projectType,
}) {
  const { pass, warn, fail } = report.summary;
  const outcome =
    exitCode === 2
      ? "CLI internal error"
      : fail > 0 || report.ok === false
        ? "FAILED (doctor FAIL present)"
        : warn > 0
          ? "PASSED with WARN"
          : "PASSED";

  return `# agent-kit doctor

| Field | Value |
| --- | --- |
| Outcome | ${outcome} |
| agent-kit version | ${agentKitVersion} |
| project type | ${projectType} |
| PASS | ${pass} |
| WARN | ${warn} |
| FAIL | ${fail} |
| doctor exit code | ${exitCode} |
| Runner OS | ${os} |
| Node.js | ${nodeVersion} |

## Main WARN

${formatFindings(report.findings, "WARN")}

## Main FAIL

${formatFindings(report.findings, "FAIL")}
`;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
    return;
  }

  const exitCode = Number.parseInt(String(options.exitCode), 10);
  if (!Number.isInteger(exitCode)) {
    console.error(`Invalid --exit-code: ${options.exitCode}`);
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = readReport(options.report);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    const fallback = `# agent-kit doctor

Failed to parse doctor JSON output.

- agent-kit version: ${options.agentKitVersion}
- project type: ${options.projectType}
- doctor exit code: ${exitCode}
- Runner OS: ${options.os}
- Node.js: ${options.nodeVersion}
- Error: ${message}
`;
    if (options.summaryFile) {
      fs.appendFileSync(options.summaryFile, fallback, "utf8");
    }
    process.exitCode = 1;
    return;
  }

  const markdown = buildMarkdown({
    report,
    exitCode,
    agentKitVersion: options.agentKitVersion,
    nodeVersion: options.nodeVersion,
    os: options.os,
    projectType: options.projectType,
  });

  if (options.summaryFile) {
    fs.appendFileSync(options.summaryFile, markdown, "utf8");
  } else {
    process.stdout.write(markdown);
  }

  if (exitCode === 2 || exitCode < 0 || exitCode > 1) {
    console.error(`agent-kit CLI error (exit code ${exitCode})`);
    process.exitCode = 1;
    return;
  }

  if (report.summary.fail > 0 || report.ok === false) {
    console.error(
      `doctor reported FAIL: ${report.summary.pass} PASS / ${report.summary.warn} WARN / ${report.summary.fail} FAIL`,
    );
    process.exitCode = 1;
    return;
  }

  // WARN-only or clean PASS → success
  process.exitCode = 0;
}

main();
