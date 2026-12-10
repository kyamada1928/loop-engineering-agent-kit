import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { processTelegramResponse } from "./bridge.mjs";

export async function runTelegramResponse(options) {
  const env = options.env ?? process.env;
  const stateRoot = validateStateRoot(env, {
    sourceRepo: options.sourceRepo ?? process.cwd(),
    allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
    kitRoot: options.kitRoot ?? kitRepositoryRoot(),
  });
  return processTelegramResponse({ stateRoot, inbound: options.inbound, env });
}
