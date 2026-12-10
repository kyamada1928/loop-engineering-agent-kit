import path from "node:path";
import { analyzeProject } from "../detectors/analyze.js";
import { planGeneratedFiles } from "../generators/index.js";
import {
  copyFileBackup,
  pathExists,
  resolveSafePath,
  writeTextFileSafe,
} from "../utils/filesystem.js";
import { formatList, printBlank, printError, printInfo, printWarn } from "../utils/output.js";

export interface InitOptions {
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  cwd?: string;
}

export interface InitResult {
  rootDir: string;
  projectType: string;
  packageManager: string;
  written: string[];
  skipped: string[];
  backedUp: string[];
  warnings: string[];
}

export class InitConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitConflictError";
  }
}

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  void options.yes;

  const profile = await analyzeProject(rootDir);
  const plans = planGeneratedFiles(profile);

  const existing: string[] = [];
  for (const plan of plans) {
    const absolute = resolveSafePath(rootDir, plan.relativePath);
    if (await pathExists(absolute)) {
      existing.push(plan.relativePath);
    }
  }

  if (existing.length > 0 && !force && !dryRun) {
    throw new InitConflictError(
      [
        "Refusing to overwrite existing files without --force:",
        ...existing.map((file) => `  - ${file}`),
        "Re-run with --force to backup and overwrite, or --dry-run to preview.",
      ].join("\n"),
    );
  }

  printInfo(`Target: ${rootDir}`);
  printInfo(`Project type: ${profile.projectType}`);
  printInfo(`Build system: ${profile.buildSystem}`);
  printInfo(`Dependency manager: ${profile.dependencyManager}`);
  if (profile.apple?.selectedProject) {
    printInfo(`Xcode project: ${profile.apple.selectedProject}`);
  }
  if (profile.apple?.selectedWorkspace) {
    printInfo(`Xcode workspace: ${profile.apple.selectedWorkspace}`);
  }
  if (profile.apple) {
    printInfo(
      `Package.swift: ${profile.apple.hasPackageSwift ? "detected" : "not detected"}`,
    );
  }
  if (profile.apple?.selectedScheme) {
    printInfo(`Scheme: ${profile.apple.selectedScheme}`);
  }
  if (
    profile.apple &&
    (profile.apple.selectedProject || profile.apple.selectedWorkspace)
  ) {
    printInfo(`Shared scheme: ${profile.apple.sharedScheme}`);
  }
  if (profile.apple?.buildDestination) {
    printInfo(`Build destination: ${profile.apple.buildDestination}`);
  }
  if (profile.apple?.swift?.toolsVersion) {
    printInfo(`Swift tools version: ${profile.apple.swift.toolsVersion}`);
  }
  if (profile.apple?.swift?.platforms.ios) {
    printInfo(`iOS deployment target: ${profile.apple.swift.platforms.ios}`);
  }
  printInfo(`Package manager: ${profile.packageManager}`);
  printInfo(`Supported execution OS: ${profile.supportedExecutionOS.join(", ")}`);
  printInfo("Detected commands:");
  const commandLines = [
    ...(profile.installCommand ? [`install: ${profile.installCommand}`] : []),
    ...Object.entries(profile.runCommands).map(([key, value]) => `${key}: ${value}`),
  ];
  printInfo(formatList(commandLines, "(none)"));

  if (profile.warnings.length > 0) {
    printBlank();
    printWarn("Warnings:");
    for (const warning of profile.warnings) {
      printWarn(`  - ${warning}`);
    }
  }

  printBlank();
  printInfo(dryRun ? "Planned files (dry-run):" : "Generated files:");
  printInfo(formatList(plans.map((plan) => plan.relativePath)));

  if (dryRun) {
    if (existing.length > 0) {
      printBlank();
      printWarn("Existing files that would require --force:");
      printWarn(formatList(existing));
    }
    return {
      rootDir,
      projectType: profile.projectType,
      packageManager: profile.packageManager,
      written: [],
      skipped: plans.map((plan) => plan.relativePath),
      backedUp: [],
      warnings: profile.warnings,
    };
  }

  const written: string[] = [];
  const backedUp: string[] = [];

  for (const plan of plans) {
    const absolute = resolveSafePath(rootDir, plan.relativePath);
    if (await pathExists(absolute)) {
      if (!force) {
        continue;
      }
      const backupRelative = await copyFileBackup(rootDir, plan.relativePath);
      backedUp.push(backupRelative);
      printInfo(`Backed up ${plan.relativePath} -> ${backupRelative}`);
    }

    await writeTextFileSafe(rootDir, plan.relativePath, plan.content);
    written.push(plan.relativePath);
  }

  printBlank();
  printInfo(`Wrote ${written.length} file(s).`);
  if (backedUp.length > 0) {
    printInfo(`Backups: ${backedUp.join(", ")}`);
  }

  return {
    rootDir,
    projectType: profile.projectType,
    packageManager: profile.packageManager,
    written,
    skipped: [],
    backedUp,
    warnings: profile.warnings,
  };
}

export function handleInitError(error: unknown): never {
  if (error instanceof InitConflictError) {
    printError(error.message);
    process.exitCode = 1;
    throw error;
  }
  throw error;
}
