/**
 * @param {unknown} pid
 * @returns {boolean | null} true if alive, false if dead, null if identity is ambiguous
 */
export function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ESRCH") return false;
    return null;
  }
}
