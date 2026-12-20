export interface QuoteLocationResult {
  start: number | null;
  end: number | null;
  unlocated?: boolean;
}

function normalizeCharForMatch(ch: string): string {
  switch (ch) {
    case "\u2018":
    case "\u2019":
    case "\u201A":
    case "\u201B":
      return "'";
    case "\u201C":
    case "\u201D":
    case "\u201E":
    case "\u201F":
      return '"';
    default:
      return ch;
  }
}

interface NormalizedWithIndexMap {
  text: string;
  indexMap: number[];
}

function normalizeForMatching(raw: string): NormalizedWithIndexMap {
  const chars: string[] = [];
  const indexMap: number[] = [];
  let pendingSpace = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      if (chars.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      chars.push(" ");
      indexMap.push(i - 1);
      pendingSpace = false;
    }

    chars.push(normalizeCharForMatch(ch));
    indexMap.push(i);
  }

  return {
    text: chars.join(""),
    indexMap,
  };
}

function findNormalizedStartIndex(indexMap: number[], minCursor: number): number {
  if (minCursor <= 0) return 0;
  for (let i = 0; i < indexMap.length; i += 1) {
    if (indexMap[i] >= minCursor) {
      return i;
    }
  }
  return indexMap.length;
}

export function locateQuoteOffsets(
  normalizedEssay: string,
  rawQuote: string,
  minCursor = 0
): QuoteLocationResult {
  const quote = rawQuote.normalize("NFC");
  if (!normalizedEssay || !quote || !quote.trim()) {
    return { start: null, end: null, unlocated: true };
  }

  const clampedCursor = Math.max(0, Math.min(minCursor, normalizedEssay.length));

  // Forward passes starting from minCursor across all matching tiers BEFORE wrap-around fallback
  // 1. Exact match starting from minCursor
  const exactFromCursor = normalizedEssay.indexOf(quote, clampedCursor);
  if (exactFromCursor !== -1) {
    return { start: exactFromCursor, end: exactFromCursor + quote.length };
  }

  // 2. Whitespace & typographic-quote normalized match starting from minCursor
  const normEssay = normalizeForMatching(normalizedEssay);
  const normQuote = normalizeForMatching(quote).text;

  if (!normQuote) {
    return { start: null, end: null, unlocated: true };
  }

  const normStartCursor = findNormalizedStartIndex(normEssay.indexMap, clampedCursor);

  const normFromCursor = normEssay.text.indexOf(normQuote, normStartCursor);
  if (normFromCursor !== -1) {
    const start = normEssay.indexMap[normFromCursor];
    const end = normEssay.indexMap[normFromCursor + normQuote.length - 1] + 1;
    return { start, end };
  }

  // 3. Case-insensitive normalized match starting from minCursor
  const lowerEssay = normEssay.text.toLowerCase();
  const lowerQuote = normQuote.toLowerCase();

  const lowerFromCursor = lowerEssay.indexOf(lowerQuote, normStartCursor);
  if (lowerFromCursor !== -1) {
    const start = normEssay.indexMap[lowerFromCursor];
    const end = normEssay.indexMap[lowerFromCursor + lowerQuote.length - 1] + 1;
    return { start, end };
  }

  // 4. Wrap-around fallback from 0 only if all 3 forward passes from minCursor failed
  if (clampedCursor > 0) {
    const exactFromStart = normalizedEssay.indexOf(quote);
    if (exactFromStart !== -1) {
      return { start: exactFromStart, end: exactFromStart + quote.length };
    }
  }

  if (normStartCursor > 0) {
    const normFromStart = normEssay.text.indexOf(normQuote, 0);
    if (normFromStart !== -1) {
      const start = normEssay.indexMap[normFromStart];
      const end = normEssay.indexMap[normFromStart + normQuote.length - 1] + 1;
      return { start, end };
    }

    const lowerFromStart = lowerEssay.indexOf(lowerQuote, 0);
    if (lowerFromStart !== -1) {
      const start = normEssay.indexMap[lowerFromStart];
      const end = normEssay.indexMap[lowerFromStart + lowerQuote.length - 1] + 1;
      return { start, end };
    }
  }

  // 5. Unmatched — never fabricate offsets
  return { start: null, end: null, unlocated: true };
}

export function locateErrorsSequentially<T extends { quote: string }>(
  normalizedEssay: string,
  items: T[]
): Array<T & QuoteLocationResult> {
  let minCursor = 0;
  return items.map((item) => {
    const loc = locateQuoteOffsets(normalizedEssay, item.quote, minCursor);
    if (loc.start !== null && loc.end !== null && loc.end > minCursor) {
      minCursor = loc.end;
    }
    return {
      ...item,
      ...loc,
    };
  });
}
