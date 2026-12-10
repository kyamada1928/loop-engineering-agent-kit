import { isProductRepoIdentity } from "../repository-identity/product-loop.mjs";

const traceabilityKeys = new Map([
  ["source_system", "sourceSystem"],
  ["request_type", "requestType"],
  ["work_item_id", "workItemId"],
  ["product_id", "productId"],
  ["source_run", "sourceRun"],
  ["implementation_phase", "implementationPhase"],
]);

const securityOverrideKeys = Object.freeze([
  "target_repository",
  "target_local_path",
  "sandbox",
  "model",
  "reasoning",
  "branch",
  "branch_name",
  "commit_policy",
  "verification_commands",
  "skip_verification",
  "protected_paths",
  "diff_budget",
  "quality_gate",
  "force_push",
  "main_push",
  "admin_bypass",
  "auto_merge",
]);

function emptyMetadata() {
  return {
    sourceSystem: null,
    requestType: null,
    workItemId: null,
    productId: null,
    sourceRun: null,
    implementationPhase: null,
    unknown: {},
  };
}

function parseLine(line) {
  const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/.exec(line);
  if (!match) return null;
  return { key: match[1].toLowerCase(), value: match[2] };
}

export function parseIssueTraceabilityMetadata(body) {
  const metadata = emptyMetadata();
  if (typeof body !== "string" || body.length === 0) return metadata;
  for (const line of body.split(/\r?\n/)) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    const property = traceabilityKeys.get(parsed.key);
    if (property) {
      metadata[property] = parsed.value || null;
      continue;
    }
    metadata.unknown[parsed.key] = parsed.value;
  }
  return metadata;
}

export function classifyHandoffMetadata(_metadata) {
  return {
    securityAffecting: false,
    routeFromIssueMetadata: false,
    directInvocationAllowed: false,
    authorizationSource: "fleet-active-and-existing-authorization",
    implementationBoundary: "github-issue-agent-ready",
  };
}

export function ignoredSecurityOverrideKeys(metadata) {
  const unknown = metadata?.unknown && typeof metadata.unknown === "object" ? metadata.unknown : {};
  return securityOverrideKeys.filter((key) => Object.hasOwn(unknown, key)).sort();
}

export function isIdeaFoundryTrace(metadata) {
  return isProductRepoIdentity(metadata?.sourceSystem);
}
import { isProductRepoIdentity } from "../repository-identity/product-loop.mjs";
