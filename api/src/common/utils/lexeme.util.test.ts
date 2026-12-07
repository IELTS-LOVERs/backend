import { describe, expect, it } from "vitest";
import {
  computeWordMatchScore,
  extractLemmas,
  normalizeLexeme,
  normalizeWordFamily,
} from "./lexeme.util.js";

describe("lexeme.util", () => {
  describe("normalizeLexeme", () => {
    it("normalizes unicode NFC/NFKC, lowercases, trims, and collapses internal whitespace", () => {
      // NFD "e" + combining acute accent -> NFC/NFKC "é"
      expect(normalizeLexeme("  E\u0301cole   Nationale \n\t Test  ")).toBe(
        "école nationale test"
      );
      // Compatibility ligature / fullwidth ASCII normalized by NFKC
      expect(normalizeLexeme("  \uFB01nd  \uFF34est  ")).toBe("find test");
    });

    it("strips leading and trailing punctuation and quotes while preserving internal hyphens and apostrophes", () => {
      expect(normalizeLexeme('  “Self-study!”  ')).toBe("self-study");
      expect(normalizeLexeme("don't,")).toBe("don't");
      expect(normalizeLexeme("('well-known?')")).toBe("well-known");
      expect(normalizeLexeme("— “O’Clock.” —")).toBe("o'clock");
      expect(normalizeLexeme("21st-century;")).toBe("21st-century");
    });

    it("returns empty string for empty or punctuation-only input", () => {
      expect(normalizeLexeme("")).toBe("");
      expect(normalizeLexeme("   ... !!! \"\"  ")).toBe("");
    });

    it("handles Vietnamese multi-combining diacritics, primes, guillemets, non-breaking spaces, and outer dashes", () => {
      expect(normalizeLexeme("Tie\u0302\u0301ng\u00A0Vie\u0323\u0302t")).toBe("tiếng việt");
      expect(normalizeLexeme("«It\u2032s   well-known»")).toBe("it's well-known");
      expect(normalizeLexeme("  \u2018L\u2019esprit\u2019  ")).toBe("l'esprit");
    });
  });

  describe("normalizeWordFamily", () => {
    it("normalizes, filters empty strings, and deduplicates preserving first-seen order", () => {
      expect(
        normalizeWordFamily([
          ' "Mitigate!" ',
          "MITIGATE",
          "mitigation.",
          "  ",
          "mitigating",
          "Mitigation",
        ])
      ).toEqual(["mitigate", "mitigation", "mitigating"]);
    });
  });

  describe("extractLemmas", () => {
    it("extracts base lemmas and normalized tokens for common English inflections", () => {
      expect(extractLemmas("Studies")).toContain("study");
      expect(extractLemmas("Studies")).toContain("studies");
      expect(extractLemmas("studied")).toContain("study");
      expect(extractLemmas("running")).toContain("run");
      expect(extractLemmas("making")).toContain("make");
      expect(extractLemmas("boxes")).toContain("box");
      expect(extractLemmas("children's")).toContain("children");
      expect(extractLemmas("happily")).toContain("happy");
    });

    it("returns deduplicated empty-free candidates for phrases and blank input", () => {
      expect(extractLemmas("   ")).toEqual([]);
      const lemmas = extractLemmas("Self-study, self-study!");
      expect(new Set(lemmas).size).toBe(lemmas.length);
      expect(lemmas).toContain("self-study");
    });
  });

  describe("computeWordMatchScore", () => {
    it("returns 1 for exact normalized matches and 0 for empty inputs", () => {
      expect(computeWordMatchScore(' "Self-study!" ', "self-study")).toBe(1);
      expect(computeWordMatchScore("", "mitigate")).toBe(0);
      expect(computeWordMatchScore("mitigate", "   ")).toBe(0);
    });

    it("scores lemma matches higher than prefix matches and prefix higher than unrelated words", () => {
      const exact = computeWordMatchScore("study", "Study");
      const lemma = computeWordMatchScore("studies", "study");
      const prefix = computeWordMatchScore("mitigat", "mitigate");
      const unrelated = computeWordMatchScore("apple", "mitigate");

      expect(exact).toBe(1);
      expect(lemma).toBeGreaterThan(prefix);
      expect(lemma).toBeLessThan(1);
      expect(prefix).toBeGreaterThan(unrelated);
      expect(unrelated).toBeGreaterThanOrEqual(0);
    });
  });
});
