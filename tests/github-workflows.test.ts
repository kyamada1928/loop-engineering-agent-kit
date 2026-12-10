import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("GitHub workflow action pins", () => {
  it("keeps the 3OS matrix manual-only", async () => {
    const ci = await fs.readFile(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
    const workflow = YAML.parse(ci);

    expect(workflow.on).toEqual({ workflow_dispatch: null });
    expect(workflow.on).not.toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("push");
    expect(workflow.jobs.test.strategy.matrix.os).toEqual([
      "ubuntu-latest",
      "windows-latest",
      "macos-latest",
    ]);
  });

  it("keeps the reusable doctor selftest manual-only", async () => {
    const selftest = await fs.readFile(
      path.join(root, ".github", "workflows", "reusable-agent-doctor-selftest.yml"),
      "utf8",
    );
    const workflow = YAML.parse(selftest);

    expect(workflow.on).toEqual({ workflow_dispatch: null });
    expect(workflow.on).not.toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("push");
  });

  it("uses released major versions for first-party setup actions", async () => {
    const workflowDir = path.join(root, ".github", "workflows");
    const workflowFiles = await fs.readdir(workflowDir);
    const workflows = await Promise.all(
      workflowFiles
        .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
        .map((file) => fs.readFile(path.join(workflowDir, file), "utf8")),
    );
    const allWorkflowYaml = workflows.join("\n---\n");

    expect(allWorkflowYaml).toContain("uses: actions/checkout@v4");
    expect(allWorkflowYaml).toContain("uses: actions/setup-node@v4");
    expect(allWorkflowYaml).not.toMatch(/uses: actions\/(?:checkout|setup-node)@v[5-9]/);
  });
});
