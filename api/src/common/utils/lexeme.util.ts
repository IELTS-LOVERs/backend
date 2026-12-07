const TYPOGRAPHIC_SINGLE_QUOTES = /[\u2018\u2019\u201B\u2032]/g;
const TYPOGRAPHIC_DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g;
const EDGE_PUNCTUATION_OR_SPACE = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
const TOKEN_SPLIT_REGEX = /[\s,.;:!?()[\]{}"/\\|<>~`@#$%^&*+=]+/u;

/**
 * Normalizes a vocabulary word or phrase into a canonical dictionary/lexeme key:
 * NFKC normalization, ASCII quote normalization, lowercasing, whitespace collapsing,
 * and outer punctuation stripping while preserving internal hyphens and apostrophes.
 */
export function normalizeLexeme(text: string): string {
  if (!text) return "";

  return text
    .normalize("NFKC")
    .replace(TYPOGRAPHIC_SINGLE_QUOTES, "'")
    .replace(TYPOGRAPHIC_DOUBLE_QUOTES, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(EDGE_PUNCTUATION_OR_SPACE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalizes an array of word-family members, dropping empty entries and
 * deduplicating while preserving first-seen order.
 */
export function normalizeWordFamily(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const word of words) {
    const normalized = normalizeLexeme(word);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }

  return result;
}

const SHORT_VOWELS = new Set(["a", "e", "i", "o", "u"]);

function deriveTokenLemmas(token: string): string[] {
  const candidates: string[] = [];
  const push = (value: string) => {
    const cleaned = normalizeLexeme(value);
    if (cleaned && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }
  };

  push(token);

  let base = token;
  if (base.endsWith("'s") && base.length > 2) {
    base = base.slice(0, -2);
    push(base);
  } else if (base.endsWith("s'") && base.length > 2) {
    base = base.slice(0, -1);
    push(base);
  }

  if (base.endsWith("ies") && base.length > 4) {
    push(`${base.slice(0, -3)}y`);
  } else if (base.endsWith("ied") && base.length > 4) {
    push(`${base.slice(0, -3)}y`);
  } else if (base.endsWith("ves") && base.length > 4) {
    push(`${base.slice(0, -3)}f`);
    push(`${base.slice(0, -3)}fe`);
  } else if (
    /(ches|shes|sses|xes|zes)$/.test(base) &&
    base.length > 4
  ) {
    push(base.slice(0, -2));
  } else if (base.endsWith("es") && base.length > 3) {
    push(base.slice(0, -1));
    push(base.slice(0, -2));
  } else if (
    base.endsWith("s") &&
    base.length > 3 &&
    !base.endsWith("ss") &&
    !base.endsWith("us") &&
    !base.endsWith("is")
  ) {
    push(base.slice(0, -1));
  }

  if (base.endsWith("ing") && base.length > 5) {
    const stem = base.slice(0, -3);
    push(stem);
    if (
      stem.length >= 2 &&
      stem[stem.length - 1] === stem[stem.length - 2] &&
      !SHORT_VOWELS.has(stem[stem.length - 1]!)
    ) {
      push(stem.slice(0, -1));
    } else {
      push(`${stem}e`);
    }
  }

  if (base.endsWith("ed") && base.length > 4) {
    const stem = base.slice(0, -2);
    push(stem);
    push(`${stem}e`);
    if (
      stem.length >= 2 &&
      stem[stem.length - 1] === stem[stem.length - 2] &&
      !SHORT_VOWELS.has(stem[stem.length - 1]!)
    ) {
      push(stem.slice(0, -1));
    }
  }

  if (base.endsWith("ily") && base.length > 4) {
    push(`${base.slice(0, -3)}y`);
  } else if (base.endsWith("ly") && base.length > 4) {
    push(base.slice(0, -2));
  }

  return candidates;
}

/**
 * Extracts normalized tokens and lightweight English inflectional lemma
 * candidates from a word or short phrase, deduplicated in deterministic order.
 */
export function extractLemmas(text: string): string[] {
  const normalized = normalizeLexeme(text);
  if (!normalized) return [];

  const tokens = normalized
    .split(TOKEN_SPLIT_REGEX)
    .map((part) => normalizeLexeme(part))
    .filter(Boolean);

  const seen = new Set<string>();
  const result: string[] = [];

  for (const token of tokens) {
    for (const candidate of deriveTokenLemmas(token)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        result.push(candidate);
      }
    }
  }

  return result;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost
      );
    }
    [prev, curr] = [curr, prev];
  }

  return prev[n]!;
}

/**
 * Computes a deterministic match score in [0, 1] between a search query and
 * a target lexeme/phrase using normalized exact, lemma, prefix, and edit similarity.
 */
export function computeWordMatchScore(query: string, target: string): number {
  const q = normalizeLexeme(query);
  const t = normalizeLexeme(target);
  if (!q || !t) return 0;

  if (q === t) return 1;

  const qLemmas = extractLemmas(q);
  const tLemmas = new Set(extractLemmas(t));
  if (qLemmas.some((lemma) => tLemmas.has(lemma))) {
    return 0.9;
  }

  if (t.startsWith(q) || (q.length >= 3 && q.startsWith(t))) {
    const minLen = Math.min(q.length, t.length);
    const maxLen = Math.max(q.length, t.length);
    return Number((0.7 + 0.15 * (minLen / maxLen)).toFixed(4));
  }

  if (t.includes(q) || q.includes(t)) {
    const minLen = Math.min(q.length, t.length);
    const maxLen = Math.max(q.length, t.length);
    return Number((0.5 + 0.15 * (minLen / maxLen)).toFixed(4));
  }

  const maxLen = Math.max(q.length, t.length);
  const dist = levenshteinDistance(q, t);
  const similarity = Math.max(0, 1 - dist / maxLen);
  return Number((similarity * 0.65).toFixed(4));
}
