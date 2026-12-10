import { isTerminalDispatchState } from "../terminal-state-reconciler/states.mjs";

/** Keep the serialized schema distinct from the state the consumer acts on. */
export function normalizeDispatchState(request) {
  const hasState = Object.prototype.hasOwnProperty.call(request ?? {}, "state");
  const serializedState = hasState ? request.state : "MISSING";
  const effectiveState = request?.state ?? "pending";
  return {
    serializedState,
    effectiveState,
    terminal: isTerminalDispatchState(effectiveState),
  };
}
