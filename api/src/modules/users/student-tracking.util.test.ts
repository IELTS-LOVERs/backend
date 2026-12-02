import { describe, expect, it } from "vitest";
import { computeExamDeadlineMeta } from "./student-tracking.util.js";

describe("computeExamDeadlineMeta", () => {
  const fixedNow = new Date("2026-06-01T05:00:00.000Z"); // 2026-06-01 12:00 VN

  it("returns null & false when examDate is missing or invalid", () => {
    expect(computeExamDeadlineMeta(null, fixedNow)).toEqual({
      daysToExam: null,
      isExamWithinTwoMonths: false,
    });
    expect(computeExamDeadlineMeta("not-a-date", fixedNow)).toEqual({
      daysToExam: null,
      isExamWithinTwoMonths: false,
    });
  });

  it("flags dates from 0 up to 60 days ahead in Vietnam timezone", () => {
    expect(computeExamDeadlineMeta("2026-06-01T00:00:00.000Z", fixedNow)).toEqual({
      daysToExam: 0,
      isExamWithinTwoMonths: true,
    });
    expect(computeExamDeadlineMeta("2026-07-31T00:00:00.000Z", fixedNow)).toEqual({
      daysToExam: 60,
      isExamWithinTwoMonths: true,
    });
    expect(computeExamDeadlineMeta("2026-08-01T00:00:00.000Z", fixedNow)).toEqual({
      daysToExam: 61,
      isExamWithinTwoMonths: false,
    });
    expect(computeExamDeadlineMeta("2026-05-31T00:00:00.000Z", fixedNow)).toEqual({
      daysToExam: -1,
      isExamWithinTwoMonths: false,
    });
  });
});
