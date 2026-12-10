import fs from "node:fs";
import path from "node:path";

/*
 * The repoKey stays "loop-engineering-product" across GitHub renames: it keys the
 * Fleet registry, the OpenClaw repo map, Discord routes and worktree paths, so
 * keeping it stable means a rename does not move any of those.
 * The GitHub identity and the namespace for new state follow the current name.
 */
const CANONICAL = Object.freeze({
  architectureRole: "product_loop",
  repoKey: "loop-engineering-product",
  githubRepo: "kyamada1928/loop-idea-foundry",
  stateNamespace: "kyamada1928--loop-idea-foundry",
});

/** Earlier GitHub names, newest first. Their state is read, never copied or rewritten. */
const LEGACY = Object.freeze([
  Object.freeze({
    architectureRole: "product_loop",
    repoKey: "loop-engineering-product",
    githubRepo: "kyamada1928/loop-engineering-product",
    stateNamespace: "kyamada1928--loop-engineering-product",
  }),
  Object.freeze({
    architectureRole: "product_loop",
    repoKey: "idea-foundry",
    githubRepo: "kyamada1928/idea-foundry",
    stateNamespace: "kyamada1928--idea-foundry",
  }),
]);

/** The current GitHub repository name, accepted as a repo key alias. */
const CURRENT_NAME_ALIAS = CANONICAL.githubRepo.split("/")[1];

const INPUTS = new Map();
function addInput(key, entry) {
  const normalized = key.toLowerCase();
  // The canonical entry wins over a legacy entry that shares its repoKey.
  if (!INPUTS.has(normalized)) INPUTS.set(normalized, entry);
}
addInput(CANONICAL.repoKey, CANONICAL);
addInput(CANONICAL.githubRepo, CANONICAL);
addInput(CURRENT_NAME_ALIAS, CANONICAL);
for (const legacy of LEGACY) {
  addInput(legacy.repoKey, legacy);
  addInput(legacy.githubRepo, legacy);
}

function identityKey(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

function matchProductRepoIdentity(value) {
  const normalized = identityKey(value);
  const matched = normalized ? INPUTS.get(normalized) : null;
  if (!matched) throw new Error("Unknown Product Loop repository identity");
  return matched;
}

export function getCanonicalProductRepoIdentity() {
  return { ...CANONICAL };
}

export function getLegacyProductRepoIdentities() {
  return LEGACY.map((legacy) => ({ ...legacy }));
}

export function normalizeProductRepoIdentity(value) {
  const matched = matchProductRepoIdentity(value);
  return {
    ...CANONICAL,
    matchedIdentity: matched === CANONICAL ? "canonical" : "legacy",
    matchedValue: value,
  };
}

export function isProductRepoIdentity(value) {
  try {
    normalizeProductRepoIdentity(value);
    return true;
  } catch {
    return false;
  }
}

export function productNamespaceCandidates(value) {
  const matched = matchProductRepoIdentity(value);
  // A name sees state written under itself and under every name older than it,
  // never under a newer one: that is exactly what it could see while it was current.
  const chain = [CANONICAL, ...LEGACY];
  return chain.slice(chain.indexOf(matched)).map((entry) => entry.stateNamespace);
}

function assertClaimLookupOptions(options) {
  if (!options || typeof options !== "object") throw new Error("Product claim lookup options are required");
  if (typeof options.stateRoot !== "string" || !path.isAbsolute(options.stateRoot)) {
    throw new Error("Product claim stateRoot must be absolute");
  }
  if (!Number.isInteger(options.issueNumber) || options.issueNumber < 1) {
    throw new Error("Product claim issueNumber must be a positive integer");
  }
  if (options.kind !== "claims" && options.kind !== "write-claims") {
    throw new Error("Product claim kind is invalid");
  }
}

export function productClaimPathCandidates(options) {
  assertClaimLookupOptions(options);
  return productNamespaceCandidates(options.identity).map((namespace) =>
    path.join(options.stateRoot, options.kind, namespace, `issue-${options.issueNumber}`),
  );
}

/** Read-only resolver; it never copies or rewrites existing state. */
export function resolveProductClaimPath(options) {
  const candidates = productClaimPathCandidates(options);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}
