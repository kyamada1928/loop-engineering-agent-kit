import { stringify } from "yaml";
import {
  AGENT_KIT_VERSION,
  DEFAULT_LIMITS,
  SCHEMA_VERSION,
  defaultPermissionsFor,
} from "../config/defaults.js";
import type {
  AgentKitConfig,
  AgentKitProjectConfig,
  AgentKitSwiftConfig,
  ProjectProfile,
} from "../types/index.js";

function buildSwiftConfig(profile: ProjectProfile): AgentKitSwiftConfig | undefined {
  const swift = profile.apple?.swift;
  if (!swift) {
    return undefined;
  }

  const config: AgentKitSwiftConfig = {
    hasTestTargets: swift.hasTestTargets,
  };
  if (swift.toolsVersion) {
    config.toolsVersion = swift.toolsVersion;
  }
  if (Object.keys(swift.platforms).length > 0) {
    config.platforms = { ...swift.platforms };
  }
  return config;
}

function buildProjectConfig(profile: ProjectProfile): AgentKitProjectConfig {
  const project: AgentKitProjectConfig = {
    type: profile.projectType,
    packageManager: profile.packageManager,
    buildSystem: profile.buildSystem,
    dependencyManager: profile.dependencyManager,
    supportedExecutionOS: [...profile.supportedExecutionOS],
  };

  if (profile.apple) {
    project.hasPackageSwift = profile.apple.hasPackageSwift;
    project.hasTestTargets = profile.apple.hasTestEvidence;
    if (profile.apple.selectedProject) {
      project.xcodeProject = profile.apple.selectedProject;
    }
    if (profile.apple.selectedWorkspace) {
      project.xcodeWorkspace = profile.apple.selectedWorkspace;
    }
    if (profile.apple.selectedScheme) {
      project.scheme = profile.apple.selectedScheme;
    }
    if (profile.apple.selectedProject || profile.apple.selectedWorkspace) {
      project.sharedScheme = profile.apple.sharedScheme;
    }
    if (profile.apple.buildDestination) {
      project.buildDestination = profile.apple.buildDestination;
    }
    const swift = buildSwiftConfig(profile);
    if (swift) {
      project.swift = swift;
    }
  }

  return project;
}

export function buildConfig(profile: ProjectProfile): AgentKitConfig {
  const commands: AgentKitConfig["commands"] = {};

  if (profile.installCommand) {
    commands.install = profile.installCommand;
  }

  const optionalKeys = [
    "resolve",
    "lint",
    "typecheck",
    "test",
    "build",
    "format",
    "format:check",
  ] as const;

  for (const key of optionalKeys) {
    const value = profile.runCommands[key];
    if (value) {
      commands[key] = value;
    }
  }

  const config: AgentKitConfig = {
    schemaVersion: SCHEMA_VERSION,
    agentKitVersion: AGENT_KIT_VERSION,
    project: buildProjectConfig(profile),
    commands,
    permissions: defaultPermissionsFor(profile.projectType),
    limits: { ...DEFAULT_LIMITS },
  };

  if (profile.projectType === "ios" || profile.projectType === "swift") {
    config.qualityGate = { isolatedParity: "required" };
  }

  return config;
}

export function renderConfigYaml(config: AgentKitConfig): string {
  return stringify(config, {
    lineWidth: 0,
    defaultStringType: "PLAIN",
    defaultKeyType: "PLAIN",
  });
}

export function generateConfigFile(profile: ProjectProfile): string {
  return renderConfigYaml(buildConfig(profile));
}
