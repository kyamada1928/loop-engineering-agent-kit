import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("Product Loop repository identity compatibility", () => {
  it("normalizes canonical and legacy repo keys and GitHub identities", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const identity = await import("../scripts/repository-identity/product-loop.mjs");
    expect(identity.normalizeProductRepoIdentity("loop-engineering-product").repoKey).toBe("loop-engineering-product");
    expect(identity.normalizeProductRepoIdentity("idea-foundry").repoKey).toBe("loop-engineering-product");
    expect(identity.normalizeProductRepoIdentity("kyamada1928/idea-foundry").githubRepo).toBe(
      "kyamada1928/loop-idea-foundry",
    );
    expect(identity.normalizeProductRepoIdentity("kyamada1928/loop-engineering-product").githubRepo).toBe(
      "kyamada1928/loop-idea-foundry",
    );
    expect(identity.normalizeProductRepoIdentity("kyamada1928/loop-engineering-product").matchedIdentity).toBe("legacy");
    expect(identity.normalizeProductRepoIdentity("kyamada1928/loop-idea-foundry").matchedIdentity).toBe("canonical");
    expect(identity.normalizeProductRepoIdentity("loop-idea-foundry").repoKey).toBe("loop-engineering-product");
    expect(identity.normalizeProductRepoIdentity("loop-engineering-product").matchedIdentity).toBe("canonical");
    expect(identity.normalizeProductRepoIdentity("kyamada1928/loop-engineering-product").architectureRole).toBe(
      "product_loop",
    );
    expect(identity.isProductRepoIdentity("unknown-repository")).toBe(false);
    expect(() => identity.normalizeProductRepoIdentity("unknown-repository")).toThrow("Unknown Product Loop repository identity");
  });

  it("resolves canonical lookups to an existing legacy claim namespace without copying or rewriting it", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const identity = await import("../scripts/repository-identity/product-loop.mjs");
    const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "product-loop-identity-"));
    const legacy = path.join(stateRoot, "write-claims", "kyamada1928--idea-foundry", "issue-9");
    await fs.mkdir(legacy, { recursive: true });

    expect(
      identity.resolveProductClaimPath({
        stateRoot,
        identity: "loop-engineering-product",
        issueNumber: 9,
        kind: "write-claims",
      }),
    ).toBe(legacy);
    expect(identity.productNamespaceCandidates("loop-engineering-product")).toEqual([
      "kyamada1928--loop-idea-foundry",
      "kyamada1928--loop-engineering-product",
      "kyamada1928--idea-foundry",
    ]);
    expect(identity.productNamespaceCandidates("kyamada1928/loop-idea-foundry")).toEqual([
      "kyamada1928--loop-idea-foundry",
      "kyamada1928--loop-engineering-product",
      "kyamada1928--idea-foundry",
    ]);
    expect(identity.productNamespaceCandidates("kyamada1928/loop-engineering-product")).toEqual([
      "kyamada1928--loop-engineering-product",
      "kyamada1928--idea-foundry",
    ]);
    expect(identity.productNamespaceCandidates("idea-foundry")).toEqual(["kyamada1928--idea-foundry"]);
  });

  it("makes existing legacy claims and write-claims readable through canonical GitHub identity", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/issue-scanner/claim.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const writeClaim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "product-loop-identity-"));
    claim.createIssueClaim({ stateRoot, githubRepo: "kyamada1928/idea-foundry", issueNumber: 2, runId: "legacy-run", pid: 1 });
    writeClaim.createWriteClaim({ stateRoot, githubRepo: "kyamada1928/idea-foundry", issueNumber: 2, runId: "legacy-write", pid: 1 });
    expect(claim.readClaimMetadata(claim.claimPath(stateRoot, "kyamada1928", "loop-engineering-product", 2)).runId).toBe("legacy-run");
    expect(
      writeClaim.readWriteClaim({ stateRoot, githubRepo: "kyamada1928/loop-engineering-product", issueNumber: 2 }).runId,
    ).toBe("legacy-write");
  });

  it("selects the canonical namespace for new work while keeping legacy config on the legacy namespace", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const identity = await import("../scripts/repository-identity/product-loop.mjs");
    const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "product-loop-identity-"));
    expect(
      identity.resolveProductClaimPath({ stateRoot, identity: "loop-engineering-product", issueNumber: 1, kind: "claims" }),
    ).toBe(path.join(stateRoot, "claims", "kyamada1928--loop-idea-foundry", "issue-1"));
    expect(
      identity.resolveProductClaimPath({ stateRoot, identity: "idea-foundry", issueNumber: 1, kind: "claims" }),
    ).toBe(path.join(stateRoot, "claims", "kyamada1928--idea-foundry", "issue-1"));
  });

  it("keeps in-flight claims written under the previous GitHub name reachable after the rename", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/issue-scanner/claim.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const writeClaim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "product-loop-identity-"));
    claim.createIssueClaim({ stateRoot, githubRepo: "kyamada1928/loop-engineering-product", issueNumber: 7, runId: "pre-rename-run", pid: 1 });
    writeClaim.createWriteClaim({ stateRoot, githubRepo: "kyamada1928/loop-engineering-product", issueNumber: 7, runId: "pre-rename-write", pid: 1 });
    const previous = path.join(stateRoot, "claims", "kyamada1928--loop-engineering-product", "issue-7");
    expect(claim.claimPath(stateRoot, "kyamada1928", "loop-engineering-product", 7)).toBe(previous);
    expect(claim.claimPath(stateRoot, "kyamada1928", "loop-idea-foundry", 7)).toBe(previous);
    expect(claim.readClaimMetadata(claim.claimPath(stateRoot, "kyamada1928", "loop-idea-foundry", 7)).runId).toBe("pre-rename-run");
    expect(writeClaim.readWriteClaim({ stateRoot, githubRepo: "kyamada1928/loop-idea-foundry", issueNumber: 7 }).runId).toBe(
      "pre-rename-write",
    );
    expect(claim.claimPath(stateRoot, "kyamada1928", "loop-idea-foundry", 8)).toBe(
      path.join(stateRoot, "claims", "kyamada1928--loop-idea-foundry", "issue-8"),
    );
  });
});

describe("agent-kit self identity", () => {
  it("accepts the current and previous GitHub names of agent-kit and nothing else", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const kit = await import("../scripts/repository-identity/agent-kit.mjs");
    expect(kit.CANONICAL_AGENT_KIT_GITHUB_REPO).toBe("kyamada1928/loop-agent-kit");
    expect(kit.isAgentKitGithubRepo("kyamada1928/loop-agent-kit")).toBe(true);
    expect(kit.isAgentKitGithubRepo("kyamada1928/koki-agent-kit")).toBe(true);
    expect(kit.isAgentKitGithubRepo("Kyamada1928/Koki-Agent-Kit")).toBe(true);
    expect(kit.isAgentKitGithubRepo("kyamada1928/loop-idea-foundry")).toBe(false);
    expect(kit.isAgentKitGithubRepo("someone/koki-agent-kit")).toBe(false);
    expect(kit.isAgentKitGithubRepo(undefined)).toBe(false);
  });
});

describe("Product Loop human-decision compatibility", () => {
  it("accepts canonical and legacy ingress identity while rejecting unknown configured identity", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const ingress = await import("../scripts/human-decision-transport/idea-foundry-ingress.mjs");
    expect(ingress.ideaFoundryIngressConfig({ integrations: { ideaFoundryM8: { repoKey: "loop-engineering-product" } } }).repoKey).toBe(
      "loop-engineering-product",
    );
    expect(ingress.ideaFoundryIngressConfig({ integrations: { ideaFoundryM8: { repoKey: "idea-foundry" } } }).repoKey).toBe(
      "loop-engineering-product",
    );
    expect(() => ingress.ideaFoundryIngressConfig({ integrations: { ideaFoundryM8: { repoKey: "unknown" } } })).toThrow(
      "Unknown Product Loop repository identity",
    );
  });
});

describe("Product Loop handoff compatibility", () => {
  it("accepts historical and canonical source systems", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const metadata = await import("../scripts/idea-foundry-handoff/metadata.mjs");
    expect(metadata.isIdeaFoundryTrace({ sourceSystem: "idea-foundry" })).toBe(true);
    expect(metadata.isIdeaFoundryTrace({ sourceSystem: "loop-engineering-product" })).toBe(true);
    expect(metadata.isIdeaFoundryTrace({ sourceSystem: "loop-idea-foundry" })).toBe(true);
    expect(metadata.isIdeaFoundryTrace({ sourceSystem: "unknown" })).toBe(false);
  });
});
