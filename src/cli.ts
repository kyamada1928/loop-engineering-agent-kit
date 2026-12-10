#!/usr/bin/env node
import { Command } from "commander";
import { doctorExitCode, printDoctorReport, runDoctor } from "./commands/doctor.js";
import { InitConflictError, runInit } from "./commands/init.js";
import { AGENT_KIT_VERSION } from "./config/defaults.js";
import { printError } from "./utils/output.js";

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("agent-kit")
    .description("Scaffold and validate AI agent development settings for projects")
    .version(AGENT_KIT_VERSION);

  program
    .command("init")
    .description("Analyze the current project and generate agent-kit files")
    .option("--dry-run", "Preview actions without writing files", false)
    .option("--force", "Overwrite existing generated files after backing them up", false)
    .option("--yes", "Skip confirmation prompts (non-interactive)", false)
    .action(async (options: { dryRun?: boolean; force?: boolean; yes?: boolean }) => {
      try {
        await runInit({
          dryRun: options.dryRun === true,
          force: options.force === true,
          yes: options.yes === true,
        });
      } catch (error) {
        if (error instanceof InitConflictError) {
          printError(error.message);
          process.exitCode = 1;
          return;
        }
        throw error;
      }
    });

  program
    .command("doctor")
    .description("Validate agent-kit configuration in the current project")
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (options: { json?: boolean }) => {
      const report = await runDoctor({ json: options.json === true });
      printDoctorReport(report, options.json === true);
      process.exitCode = doctorExitCode(report);
    });

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  printError(`CLI internal error: ${message}`);
  process.exitCode = 2;
});
