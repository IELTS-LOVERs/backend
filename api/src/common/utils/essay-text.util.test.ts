import { describe, expect, it } from "vitest";
import cases from "./essay-text.cases.json" with { type: "json" };
import { countEssayWords, normalizeEssayText } from "./essay-text.util.js";

interface NormalizeCase {
  name: string;
  input: string;
  expected: string;
}

interface WordCountCase {
  name: string;
  input: string;
  expected: number;
}

describe("normalizeEssayText", () => {
  for (const testCase of (cases as { normalizeCases: NormalizeCase[] }).normalizeCases) {
    it(testCase.name, () => {
      expect(normalizeEssayText(testCase.input)).toBe(testCase.expected);
    });
  }

  it("is idempotent", () => {
    const raw = "\r\n  Intro.\r\n   \r\n\r\n\r\nBody\nLine 2.\n\n\n  ";
    const once = normalizeEssayText(raw);
    expect(normalizeEssayText(once)).toBe(once);
  });
});

describe("countEssayWords", () => {
  for (const testCase of (cases as { wordCountCases: WordCountCase[] }).wordCountCases) {
    it(testCase.name, () => {
      expect(countEssayWords(testCase.input)).toBe(testCase.expected);
    });
  }
});
