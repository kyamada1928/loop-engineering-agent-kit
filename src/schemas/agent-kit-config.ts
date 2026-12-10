import { z } from "zod";

const projectTypeSchema = z.enum(["nextjs", "nodejs", "generic", "ios", "swift", "python"]);
const packageManagerSchema = z.enum(["npm", "pnpm", "yarn", "bun", "none"]);
const buildSystemSchema = z.enum(["xcode", "swiftpm", "nodejs", "none"]);
const dependencyManagerSchema = z.enum([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "swiftpm",
  "none",
]);
const executionOsSchema = z.enum(["macos", "windows", "linux"]);

const swiftPlatformsSchema = z
  .object({
    ios: z.string().min(1).optional(),
    macos: z.string().min(1).optional(),
    tvos: z.string().min(1).optional(),
    watchos: z.string().min(1).optional(),
    visionos: z.string().min(1).optional(),
  })
  .strict();

const swiftConfigSchema = z
  .object({
    toolsVersion: z.string().min(1).optional(),
    platforms: swiftPlatformsSchema.optional(),
    hasTestTargets: z.boolean().optional(),
  })
  .strict();

/**
 * Structured verification contract consumed by the M-11c commit runner.
 *
 * `commands.*` entries are free-form shell command lines and are never executed
 * by an automated runner. A verification command is an explicit argv array, so
 * the runner can spawn it with `shell: false` and validate `argv[0]` against an
 * allowlist before running anything.
 */
const verificationCommandSchema = z
  .object({
    id: z.string().min(1).max(64),
    argv: z.array(z.string().min(1).max(256)).min(1).max(32),
  })
  .strict();

const qualityGateSchema = z
  .object({
    isolatedParity: z.enum(["off", "optional", "required"]).optional(),
  })
  .strict();

const verificationEnvironmentSchema = z
  .object({
    python: z
      .object({
        type: z.literal("venv"),
        requirements: z.string().min(1).max(256),
      })
      .strict()
      .optional(),
  })
  .strict();

export const agentKitConfigSchema = z.object({
  schemaVersion: z.number().int().positive(),
  agentKitVersion: z.string().min(1),
  project: z.object({
    type: projectTypeSchema,
    packageManager: packageManagerSchema,
    buildSystem: buildSystemSchema.optional(),
    dependencyManager: dependencyManagerSchema.optional(),
    supportedExecutionOS: z.array(executionOsSchema).optional(),
    xcodeProject: z.string().min(1).optional(),
    xcodeWorkspace: z.string().min(1).optional(),
    scheme: z.string().min(1).optional(),
    sharedScheme: z.boolean().optional(),
    buildDestination: z.string().min(1).optional(),
    hasPackageSwift: z.boolean().optional(),
    hasTestTargets: z.boolean().optional(),
    swift: swiftConfigSchema.optional(),
  }),
  commands: z
    .object({
      install: z.string().min(1).optional(),
      resolve: z.string().min(1).optional(),
      lint: z.string().min(1).optional(),
      typecheck: z.string().min(1).optional(),
      test: z.string().min(1).optional(),
      build: z.string().min(1).optional(),
      format: z.string().min(1).optional(),
      "format:check": z.string().min(1).optional(),
    })
    .strict(),
  permissions: z.object({
    writablePaths: z.array(z.string().min(1)),
    protectedPaths: z.array(z.string().min(1)),
    approvalRequiredPaths: z.array(z.string().min(1)).optional(),
  }),
  verificationCommands: z.array(verificationCommandSchema).max(8).optional(),
  verificationEnvironment: verificationEnvironmentSchema.optional(),
  qualityGate: qualityGateSchema.optional(),
  limits: z.object({
    maxRepairAttempts: z.number().int().nonnegative(),
    maxReviewAttempts: z.number().int().nonnegative(),
    maxChangedFiles: z.number().int().positive(),
    maxChangedLines: z.number().int().positive(),
    timeoutMinutes: z.number().int().positive(),
  }),
});

export type ParsedAgentKitConfig = z.infer<typeof agentKitConfigSchema>;
