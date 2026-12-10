function safeField(value) {
  return String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, "?");
}

export function formatFleetSummary(result) {
  const lines = [
    "Fleet discovery summary",
    `fleetRoot: ${result.fleetRoot}`,
    `discovered: ${result.summary.total}`,
    `eligible: ${result.summary.eligible}`,
    `ineligible: ${result.summary.ineligible}`,
    "repositories:",
  ];

  for (const repo of result.repositories) {
    const identity = repo.githubOwnerRepo ? ` ${safeField(repo.githubOwnerRepo)}` : "";
    lines.push(
      `- ${safeField(repo.classification)} ${safeField(repo.relativePath)}${identity} reason=${safeField(repo.reason)}`,
    );
  }

  return `${lines.join("\n")}\n`;
}
