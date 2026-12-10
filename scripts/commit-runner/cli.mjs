import { parseWriteRunnerArgs } from "../write-runner/cli.mjs";

/**
 * Parse commit runner argv.
 *
 * The surface is identical to the M-11b write runner on purpose: only
 * `--repo-key`, `--issue`, and `--dry-run`. There is no option for a branch
 * name, a commit message, a verification command, or a push, because M-11c
 * fixes all of them.
 *
 * `--dry-run` performs the read-only handoff validation only: no kill switch
 * requirement, no lock, no branch, no verification, no commit, no claim update.
 * @param {string[]} argv
 * @returns {{ repoKey: string, issueNumber: number, dryRun: boolean }}
 */
export function parseCommitRunnerArgs(argv) {
  return parseWriteRunnerArgs(argv);
}
