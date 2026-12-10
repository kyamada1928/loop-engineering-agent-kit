export const RECONCILED_STATE = "reconciled";

export const DISPATCH_TERMINAL_STATES = Object.freeze(new Set(["consumed", "abandoned", "superseded", "cancelled", RECONCILED_STATE]));
export const INTERACTION_TERMINAL_STATES = Object.freeze(new Set(["consumed", "failed", "deferred", "replaced", "superseded", "expired", "rejected", RECONCILED_STATE]));

export function isTerminalDispatchState(state) {
  return DISPATCH_TERMINAL_STATES.has(state);
}

export function isTerminalInteractionState(state) {
  return INTERACTION_TERMINAL_STATES.has(state);
}
