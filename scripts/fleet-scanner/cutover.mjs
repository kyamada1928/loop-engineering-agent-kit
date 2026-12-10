import { FLEET_SCANNER_LABEL, OLD_BOOKSHELF_SCANNER_LABEL } from "./constants.mjs";

export function assertNoSimultaneousScanners(statuses) {
  const oldRunning = statuses[OLD_BOOKSHELF_SCANNER_LABEL] === "running";
  const newRunning = statuses[FLEET_SCANNER_LABEL] === "running";
  if (oldRunning && newRunning) throw new Error("Old and Fleet scanners must not run simultaneously");
  return true;
}

export function planScannerCutover({ oldStatus, newStatus, validationsPassed }) {
  if (!validationsPassed) {
    return { proceed: false, actions: [], rollbackRequired: false, reasonCode: "validation-failed" };
  }
  const actions = [];
  if (oldStatus === "running" || oldStatus === "loaded") actions.push("stop-old-scanner");
  actions.push("install-new-scanner");
  if (newStatus !== "running" && newStatus !== "loaded") actions.push("load-new-scanner");
  return { proceed: true, actions, rollbackRequired: false, reasonCode: "ready" };
}

export function planRollback({ newScannerHealthy, oldScannerPreviouslyLoaded }) {
  if (newScannerHealthy) return { rollbackRequired: false, actions: [] };
  const actions = ["stop-new-scanner"];
  if (oldScannerPreviouslyLoaded) actions.push("restore-old-scanner");
  return { rollbackRequired: true, actions };
}

