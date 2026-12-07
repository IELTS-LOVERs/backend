import { describe, expect, it } from "vitest";
import { countExamPoints, isOpenEndedSkill } from "./exam-points.util.js";

describe("isOpenEndedSkill", () => {
  it("returns true for writing and speaking and false for objective/other skills", () => {
    expect(isOpenEndedSkill("writing")).toBe(true);
    expect(isOpenEndedSkill("speaking")).toBe(true);
    expect(isOpenEndedSkill("listening")).toBe(false);
    expect(isOpenEndedSkill("reading")).toBe(false);
    expect(isOpenEndedSkill("")).toBe(false);
    expect(isOpenEndedSkill(null)).toBe(false);
    expect(isOpenEndedSkill(undefined)).toBe(false);
  });
});

describe("countExamPoints", () => {
  it("excludes writing and speaking sections while summing weighted listening and reading points", () => {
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
        {
          skill: "speaking",
          questionGroups: [
            {
              questions: [{ points: 1 }, { points: 4 }],
            },
          ],
        },
      ],
    });

    expect(points).toBe(7);
  });

  it("returns 0 for writing-only or speaking-only exams", () => {
    const writingOnly = countExamPoints({
      sections: [
        {
          skill: "writing",
          questionGroups: [{ questions: [{ points: 1 }, { points: 1 }] }],
        },
      ],
    });
    const speakingOnly = countExamPoints({
      sections: [
        {
          skill: "speaking",
          questionGroups: [{ questions: [{ points: 1 }, { points: 2 }] }],
        },
      ],
    });

    expect(writingOnly).toBe(0);
    expect(speakingOnly).toBe(0);
  });

  it("returns 0 for null, undefined, or empty sections", () => {
    expect(countExamPoints(null)).toBe(0);
    expect(countExamPoints(undefined)).toBe(0);
    expect(countExamPoints({ sections: [] })).toBe(0);
  });
});
