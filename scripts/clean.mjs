import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function removePath(target) {
  await fs.rm(target, { recursive: true, force: true });
}

async function removePackArtifacts() {
  const entries = await fs.readdir(root);
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".tgz"))
      .map((name) => removePath(path.join(root, name))),
  );
}

await removePath(path.join(root, "dist"));
await removePath(path.join(root, "coverage"));
await removePackArtifacts();
console.log("Cleaned dist/, coverage/, and *.tgz artifacts.");
