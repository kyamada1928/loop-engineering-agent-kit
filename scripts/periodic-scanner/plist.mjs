import fs from "node:fs";
import path from "node:path";
import { LAUNCH_AGENT_LABEL, START_INTERVAL_SECONDS } from "./constants.mjs";
import { commitAtomicFileWrite, planAtomicFileWrite } from "./config.mjs";

/**
 * @param {string} value
 */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * @param {{
 *   nodePath: string,
 *   launcherPath: string,
 *   configPath: string,
 *   home: string,
 *   pathEnv: string,
 * }} options
 */
export function buildPlistXml({ nodePath, launcherPath, configPath, home, pathEnv }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(launcherPath)}</string>
    <string>--config</string>
    <string>${escapeXml(configPath)}</string>
  </array>
  <key>StartInterval</key>
  <integer>${START_INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(home)}</string>
    <key>PATH</key>
    <string>${escapeXml(pathEnv)}</string>
  </dict>
</dict>
</plist>
`;
}

/**
 * @param {string} plistPath
 * @param {string} contents
 * @param {{ dryRun?: boolean }} [options]
 * @returns {"unchanged" | "written" | "would-write"}
 */
export function writePlistAtomic(plistPath, contents, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const plan = planAtomicFileWrite(plistPath, contents, {
    label: "plist file",
    finalMode: 0o644,
    allowGroupWorldRead: true,
  });
  if (plan.action === "unchanged") return "unchanged";
  if (dryRun) return "would-write";
  commitAtomicFileWrite(plistPath, contents, 0o644, LAUNCH_AGENT_LABEL);
  return "written";
}

/**
 * Plan plist write without mutating the filesystem.
 * @param {string} plistPath
 * @param {string} contents
 */
export function planPlistWrite(plistPath, contents) {
  return planAtomicFileWrite(plistPath, contents, {
    label: "plist file",
    finalMode: 0o644,
    allowGroupWorldRead: true,
  });
}

/**
 * @param {string} plistPath
 * @param {string} contents
 */
export function commitPlistWrite(plistPath, contents) {
  commitAtomicFileWrite(plistPath, contents, 0o644, LAUNCH_AGENT_LABEL);
}
