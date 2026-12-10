import { GENERATED_FILES } from "../config/defaults.js";
import type { GeneratedFilePlan, ProjectProfile } from "../types/index.js";
import { generateAgentsMd } from "./agents-md.js";
import { buildConfig, generateConfigFile } from "./config.js";
import { generateGithubWorkflow } from "./github-workflow.js";

export function planGeneratedFiles(profile: ProjectProfile): GeneratedFilePlan[] {
  const config = buildConfig(profile);
  return [
    {
      relativePath: "AGENTS.md",
      content: generateAgentsMd(profile, config),
    },
    {
      relativePath: ".agent-kit.yml",
      content: generateConfigFile(profile),
    },
    {
      relativePath: ".github/workflows/agent.yml",
      content: generateGithubWorkflow(),
    },
  ];
}

export function expectedGeneratedPaths(): readonly string[] {
  return GENERATED_FILES;
}
