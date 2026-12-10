#!/usr/bin/env node
import {
  listRepositories,
  loadRegistry,
  persistRegistry,
  repositoryDiscordChannelId,
  setRepositoryDiscordChannel,
} from "./fleet-registry/registry.mjs";

const USAGE =
  "Usage: node scripts/fleet-registry.mjs <list|status> | set-discord-channel <repoKey> <discordChannelId> [--dry-run]";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === "list" || command === "status") {
    if (rest.length !== 0) throw new Error(USAGE);
    return { command };
  }
  if (command === "set-discord-channel") {
    const dryRun = rest.includes("--dry-run");
    const positional = rest.filter((arg) => arg !== "--dry-run");
    if (positional.length !== 2) throw new Error(USAGE);
    return { command, repoKey: positional[0], channelId: positional[1], dryRun };
  }
  if (command === undefined) throw new Error(USAGE);
  throw new Error(`Unsupported fleet registry command: ${command}`);
}

function safe(value) {
  return String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, "?");
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const parsed = parseArgs(argv);
  const registry = await loadRegistry({ registryPath: options.registryPath });

  if (parsed.command === "set-discord-channel") {
    const next = setRepositoryDiscordChannel(registry, parsed.repoKey, parsed.channelId);
    if (!parsed.dryRun) await persistRegistry(next, { registryPath: options.registryPath });
    process.stdout.write(
      `${parsed.dryRun ? "Dry run: would set" : "Set"} ${safe(parsed.repoKey)} discordChannelId=${safe(parsed.channelId)}\n`,
    );
    return next;
  }

  const repositories = listRepositories(registry);
  if (parsed.command === "status") {
    process.stdout.write(`Fleet registry schemaVersion=${registry.schemaVersion} repositories=${repositories.length}\n`);
    return registry;
  }

  process.stdout.write("Fleet registry repositories\n");
  for (const repository of repositories) {
    const channelId = repositoryDiscordChannelId(repository);
    const route = channelId ? ` discordChannelId=${safe(channelId)}` : "";
    process.stdout.write(`- ${safe(repository.repoKey)} ${safe(repository.identity)} state=${safe(repository.state)}${route}\n`);
  }
  return registry;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
