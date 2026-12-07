import { describe, expect, it } from "vitest";
import {
  locateErrorsSequentially,
  locateQuoteOffsets,
} from "./quote-locator.util.js";

describe("Phase 6 Challenger — quote-locator forward cursor vs wrap fallback", () => {
  it("matches smart-quoted occurrence after minCursor instead of wrapping back to earlier straight-quoted match", () => {
    const essay = "First, students don't care.\n\nSecond, students don’t care.";
    const located = locateErrorsSequentially(essay, [
      { id: 1, quote: "students don't care" },
      { id: 2, quote: "students don't care" },
    ]);

    expect(located[0]).toMatchObject({ id: 1, start: 7, end: 26 });
    expect(located[1]).toMatchObject({ id: 2, start: 37, end: 56 });
    expect(essay.slice(located[1].start!, located[1].end!)).toBe("students don’t care");
  });

  it("matches case-variant occurrence after minCursor instead of wrapping back to earlier exact-case match", () => {
    const essay = "Students care.\n\nstudents care.";
    const loc = locateQuoteOffsets(essay, "Students care", 14);

    expect(loc).toEqual({ start: 16, end: 29 });
    expect(essay.slice(loc.start!, loc.end!)).toBe("students care");
  });
});
