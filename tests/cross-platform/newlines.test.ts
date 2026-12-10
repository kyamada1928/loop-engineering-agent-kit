import { describe, expect, it } from "vitest";
import {
  detectNewlineStyle,
  normalizeNewlines,
  textEqualsIgnoreNewlineStyle,
} from "../../src/utils/newlines.js";
import { parse as parseYaml } from "yaml";

describe("newline normalization", () => {
  it("normalizes LF", () => {
    expect(normalizeNewlines("a\nb\n")).toBe("a\nb\n");
    expect(detectNewlineStyle("a\nb\n")).toBe("lf");
  });

  it("normalizes CRLF", () => {
    expect(normalizeNewlines("a\r\nb\r\n")).toBe("a\nb\n");
    expect(detectNewlineStyle("a\r\nb\r\n")).toBe("crlf");
  });

  it("handles no newlines", () => {
    expect(normalizeNewlines("abc")).toBe("abc");
    expect(detectNewlineStyle("abc")).toBe("none");
  });

  it("handles mixed newlines", () => {
    expect(normalizeNewlines("a\r\nb\nc\r")).toBe("a\nb\nc\n");
    expect(detectNewlineStyle("a\r\nb\nc")).toBe("mixed");
  });

  it("treats LF and CRLF content as equal", () => {
    const lf = "schemaVersion: 1\nproject:\n  type: nodejs\n";
    const crlf = "schemaVersion: 1\r\nproject:\r\n  type: nodejs\r\n";
    expect(textEqualsIgnoreNewlineStyle(lf, crlf)).toBe(true);
  });

  it("parses YAML with CRLF the same as LF", () => {
    const lf = "schemaVersion: 1\nagentKitVersion: 0.1.0\n";
    const crlf = "schemaVersion: 1\r\nagentKitVersion: 0.1.0\r\n";
    expect(parseYaml(lf)).toEqual(parseYaml(crlf));
  });

  it("does not ignore trailing newline differences when comparing normalized forms", () => {
    // Both normalize to same if only style differs; trailing presence is significant.
    expect(textEqualsIgnoreNewlineStyle("a\n", "a")).toBe(false);
    expect(textEqualsIgnoreNewlineStyle("a\r\n", "a\n")).toBe(true);
  });
});
