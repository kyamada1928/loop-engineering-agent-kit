# L0 L1 Fleet Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use test-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the Fleet Architecture contract and read-only Fleet Discovery foundation for future multi-repository management.

**Architecture:** Keep Fleet discovery isolated from the existing production coding pipeline. Resolve the Fleet root from fixed trusted configuration, classify eligible GitHub repositories without writing to discovered repositories, and print only safe summaries.

**Tech Stack:** Node.js 22 ESM scripts, Vitest, Git CLI read-only commands, Markdown ADR/WBS.

## Global Constraints

- Do not change M-1 through M-18 status.
- Do not implement L-2 or later registry mutation, onboarding, scanner changes, allowlist changes, runtime config changes, or BookShelf changes.
- Discovery is read-only and must not mutate discovered repositories.
- `npm run verify` is the required final PR gate.

---

### Task 1: L-0 Docs Contract

**Files:**
- Modify: `docs/WBS.md`
- Create: `docs/adr/ADR-0005-fleet-architecture.md`

**Interfaces:**
- Produces the Fleet state and boundary contract consumed by L-1 implementation.

- [ ] Update `docs/WBS.md` L section to L-0 through L-8.
- [ ] Add ADR-0005 with Fleet root, identity, states, trust, scanner, exclusion, symlink, and idea-foundry boundaries.
- [ ] Keep M-1 through M-18 unchanged and keep npm publish as optional backlog.

### Task 2: Fleet Discovery Tests

**Files:**
- Create: `tests/fleet-discovery.test.ts`

**Interfaces:**
- Consumes: future `discoverFleet(options)` from `scripts/fleet-discovery/discovery.mjs`.
- Produces: executable coverage for normal GitHub repos, invalid repos, symlinks, managed worktrees, nested repos, self exclusion, duplicates, malformed metadata, paths with spaces, and no repository mutation.

- [ ] Write tests before implementation.
- [ ] Run `npm test -- tests/fleet-discovery.test.ts` and confirm failure from missing module.

### Task 3: Read-Only Discovery Implementation

**Files:**
- Create: `scripts/fleet-discovery/config.mjs`
- Create: `scripts/fleet-discovery/git.mjs`
- Create: `scripts/fleet-discovery/discovery.mjs`
- Create: `scripts/fleet-discovery/output.mjs`
- Create: `scripts/fleet-discover.mjs`
- Modify: `package.json`

**Interfaces:**
- `discoverFleet({ fleetRoot, selfPath, managedWorktreeRoot, execFileSync })`
- `formatFleetSummary(result)`

- [ ] Implement fixed/trusted Fleet root resolution without arbitrary CLI root input.
- [ ] Implement GitHub owner/repo parsing and default branch detection.
- [ ] Exclude symlink entries, nested repositories, managed worktrees, and koki-agent-kit itself.
- [ ] Classify records as `DISCOVERED`, `ELIGIBLE`, or `INELIGIBLE`, without registry or discovered repo writes.
- [ ] Add `fleet:discover` npm script.
- [ ] Run targeted tests until green.

### Task 4: Validation and PR

**Files:**
- All changed files.

**Interfaces:**
- Produces: branch `feature/l0-l1-fleet-discovery`, commit `feat: add fleet discovery foundation`, draft PR.

- [ ] Run real read-only discovery against `/Users/example/workplaces`.
- [ ] Run `npm run verify`.
- [ ] Run `git diff --check`.
- [ ] Commit, push, and create a draft PR.
