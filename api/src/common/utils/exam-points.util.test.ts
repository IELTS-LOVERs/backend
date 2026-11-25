import { describe, expect, it } from "vitest";
import { countExamPoints } from "./exam-points.util.js";

describe("countExamPoints", () => {
  it("excludes writing sections while summing weighted listening and reading points", () => {
    const points = countExamPoints({
      sections: [
        {
          skill: "listening",
          questionGroups: [
            {
              questions: [{ points: 1 }, { points: 2 }, {}],
            },
          ],
        },
        {
          skill: "reading",
          questionGroups: [
            {
              questions: [{ points: 3 }],
            },
          ],
        },
        {
          skill: "writing",
          questionGroups: [
            {
              questions: [{ points: 1 }, { points: 5 }],
            },
          ],
        },
      ],
    });

    expect(points).toBe(7);
  });

  it("returns 0 for writing-only exams", () => {
    const points = countExamPoints({
      sections: [
        {
          skill: "writing",
          questionGroups: [{ questions: [{ points: 1 }, { points: 1 }] }],
        },
      ],
    });

    expect(points).toBe(0);
  });

  it("returns 0 for null, undefined, or empty sections", () => {
    expect(countExamPoints(null)).toBe(0);
    expect(countExamPoints(undefined)).toBe(0);
    expect(countExamPoints({ sections: [] })).toBe(0);
  });
});
