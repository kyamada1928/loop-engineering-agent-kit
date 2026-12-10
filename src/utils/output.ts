export function printInfo(message: string): void {
  console.log(message);
}

export function printWarn(message: string): void {
  console.warn(message);
}

export function printError(message: string): void {
  console.error(message);
}

export function printBlank(): void {
  console.log("");
}

export function formatList(items: string[], emptyLabel = "(none)"): string {
  if (items.length === 0) {
    return `  - ${emptyLabel}`;
  }
  return items.map((item) => `  - ${item}`).join("\n");
}
