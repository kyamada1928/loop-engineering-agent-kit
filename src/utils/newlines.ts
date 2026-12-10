/**
 * Normalize CR, LF, and CRLF to LF for content comparison.
 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Compare text ignoring newline style differences (LF vs CRLF vs CR).
 */
export function textEqualsIgnoreNewlineStyle(left: string, right: string): boolean {
  return normalizeNewlines(left) === normalizeNewlines(right);
}

export type NewlineStyle = "lf" | "crlf" | "cr" | "none" | "mixed";

export function detectNewlineStyle(text: string): NewlineStyle {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const withoutCrlf = text.replace(/\r\n/g, "");
  const lfCount = (withoutCrlf.match(/\n/g) ?? []).length;
  const crCount = (withoutCrlf.match(/\r/g) ?? []).length;

  if (crlfCount === 0 && lfCount === 0 && crCount === 0) {
    return "none";
  }
  if (crlfCount > 0 && lfCount === 0 && crCount === 0) {
    return "crlf";
  }
  if (crlfCount === 0 && lfCount > 0 && crCount === 0) {
    return "lf";
  }
  if (crlfCount === 0 && lfCount === 0 && crCount > 0) {
    return "cr";
  }
  return "mixed";
}
