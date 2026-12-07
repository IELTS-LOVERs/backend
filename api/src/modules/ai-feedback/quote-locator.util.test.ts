import { describe, expect, it } from "vitest";
import { locateErrorsSequentially, locateQuoteOffsets } from "./quote-locator.util.js";

describe("locateQuoteOffsets", () => {
  it("locates an exact quote and slices back identically", () => {
    const essay = "Technology has transformed education in many ways.";
    const quote = "transformed education";
    const loc = locateQuoteOffsets(essay, quote);

    expect(loc).toEqual({ start: 15, end: 36 });
    expect(essay.slice(loc.start!, loc.end!)).toBe(quote);
  });

  it("matches across typographic quotes and collapsed whitespace while mapping to original essay indices", () => {
    const essay = "He said, “students   shouldn’t\nignore this”.";
    const quote = 'He said, "students shouldn\'t ignore this"';
    const loc = locateQuoteOffsets(essay, quote);

    expect(loc.unlocated).toBeUndefined();
    expect(loc.start).toBe(0);
    expect(essay.slice(loc.start!, loc.end!)).toBe("He said, “students   shouldn’t\nignore this”");
  });

  it("falls back to case-insensitive matching when case differs", () => {
    const essay = "Furthermore, governments must invest in public transit.";
    const quote = "Governments must invest";
    const loc = locateQuoteOffsets(essay, quote);

    expect(loc.unlocated).toBeUndefined();
    expect(essay.slice(loc.start!, loc.end!)).toBe("governments must invest");
  });

  it("prefers match at or after minCursor and falls back to earlier match if none after minCursor", () => {
    const essay = "First error here and second error here.";
    const first = locateQuoteOffsets(essay, "error here", 0);
    const second = locateQuoteOffsets(essay, "error here", first.end!);
    const wrapped = locateQuoteOffsets(essay, "First error", second.end!);

    expect(first).toEqual({ start: 6, end: 16 });
    expect(second).toEqual({ start: 28, end: 38 });
    expect(wrapped).toEqual({ start: 0, end: 11 });
  });

  it("returns { start: null, end: null, unlocated: true } when quote cannot be located", () => {
    const essay = "Short essay about cities.";
    expect(locateQuoteOffsets(essay, "nonexistent phrase")).toEqual({
      start: null,
      end: null,
      unlocated: true,
    });
    expect(locateQuoteOffsets(essay, "   ")).toEqual({
      start: null,
      end: null,
      unlocated: true,
    });
  });
});

describe("locateErrorsSequentially", () => {
  it("advances minCursor monotonically across duplicate quotes and leaves unmatched items unlocated", () => {
    const essay = "In addition, people like cars. In addition, people buy cars.";
    const located = locateErrorsSequentially(essay, [
      { id: 1, quote: "In addition" },
      { id: 2, quote: "In addition" },
      { id: 3, quote: "not in essay" },
      { id: 4, quote: "buy cars" },
    ]);

    expect(located[0]).toMatchObject({ id: 1, start: 0, end: 11 });
    expect(located[1]).toMatchObject({ id: 2, start: 31, end: 42 });
    expect(located[2]).toMatchObject({ id: 3, start: null, end: null, unlocated: true });
    expect(located[3]).toMatchObject({ id: 4, start: 51, end: 59 });
  });
});
