import fs from "node:fs/promises";
import path from "node:path";
import { realpathSync, existsSync, lstatSync } from "node:fs";
import { isPathInsideRoot } from "./platform.js";

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf8");
}

export async function readJsonFile<T>(filePath: string): Promise<T> {
  const content = await readTextFile(filePath);
  return JSON.parse(content) as T;
}

export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

/**
 * Resolve a path under rootDir and reject escapes via .. or absolute targets.
 */
export function resolveSafePath(rootDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);

  if (!isPathInsideRoot(resolvedRoot, resolvedTarget)) {
    throw new PathEscapeError(
      `Refusing to access path outside project root: ${relativePath}`,
    );
  }

  return resolvedTarget;
}

/**
 * Ensure that writing to targetPath stays inside rootDir, including when
 * intermediate directories are symlinks or junctions.
 */
export function assertWritableInsideRoot(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);

  if (!isPathInsideRoot(resolvedRoot, resolvedTarget)) {
    throw new PathEscapeError(
      `Refusing to write outside project root: ${targetPath}`,
    );
  }

  let realRoot = resolvedRoot;
  if (existsSync(resolvedRoot)) {
    try {
      realRoot = realpathSync(resolvedRoot);
    } catch {
      realRoot = resolvedRoot;
    }
  }

  // Walk parents; if any existing path is a symlink/junction, resolve and check.
  let current = resolvedTarget;
  while (current !== resolvedRoot && current !== path.dirname(current)) {
    if (existsSync(current)) {
      const stats = lstatSync(current);
      if (stats.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(current);
        } catch (error) {
          throw new PathEscapeError(
            `Refusing to follow unresolvable link: ${current} (${
              error instanceof Error ? error.message : String(error)
            })`,
          );
        }
        // Compare against the real root so macOS /var -> /private/var does not false-positive.
        if (!isPathInsideRoot(realRoot, real)) {
          throw new PathEscapeError(
            `Refusing to follow symlink outside project root: ${current}`,
          );
        }
      }
    }
    current = path.dirname(current);
  }

  // Writes must stay under the real root when the root or parents are linked.
  const checkBase = existsSync(resolvedTarget)
    ? resolvedTarget
    : path.dirname(resolvedTarget);

  if (existsSync(checkBase)) {
    let realBase: string;
    try {
      realBase = realpathSync(checkBase);
    } catch (error) {
      throw new PathEscapeError(
        `Refusing to write via unresolvable path: ${targetPath} (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    if (!isPathInsideRoot(realRoot, realBase)) {
      throw new PathEscapeError(
        `Refusing to write outside project root via symlink: ${targetPath}`,
      );
    }
  }
}

export async function writeTextFileSafe(
  rootDir: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const absolutePath = resolveSafePath(rootDir, relativePath);
  assertWritableInsideRoot(rootDir, absolutePath);
  await ensureDir(path.dirname(absolutePath));
  await fs.writeFile(absolutePath, content, "utf8");
  return absolutePath;
}

export async function copyFileBackup(
  rootDir: string,
  relativePath: string,
): Promise<string> {
  const absolutePath = resolveSafePath(rootDir, relativePath);
  if (!(await pathExists(absolutePath))) {
    throw new Error(`Cannot backup missing file: ${relativePath}`);
  }

  const backupRelative = await nextBackupRelativePath(rootDir, relativePath);
  const backupAbsolute = resolveSafePath(rootDir, backupRelative);
  assertWritableInsideRoot(rootDir, backupAbsolute);
  await fs.copyFile(absolutePath, backupAbsolute);
  return backupRelative;
}

async function nextBackupRelativePath(
  rootDir: string,
  relativePath: string,
): Promise<string> {
  const base = `${relativePath}.agent-kit-backup`;
  if (!(await pathExists(resolveSafePath(rootDir, base)))) {
    return base;
  }

  const stamped = `${relativePath}.agent-kit-backup.${formatTimestamp(new Date())}`;
  if (!(await pathExists(resolveSafePath(rootDir, stamped)))) {
    return stamped;
  }

  let index = 2;
  while (true) {
    const candidate = `${stamped}.${index}`;
    if (!(await pathExists(resolveSafePath(rootDir, candidate)))) {
      return candidate;
    }
    index += 1;
  }
}

function formatTimestamp(date: Date): string {
  const pad = (value: number): string => value.toString().padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "T",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

export async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}
