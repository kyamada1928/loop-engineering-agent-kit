import { parseWriteRunnerArgs } from "../write-runner/cli.mjs";

/**
 * M-11d publish runner exposes the same narrow CLI as M-11b/M-11c.
 * @param {string[]} argv
 */
export function parsePublishRunnerArgs(argv) {
  return parseWriteRunnerArgs(argv);
}
