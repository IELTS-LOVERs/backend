import mongoose from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { calculateAverageBand, getTeacherDashboard } from "./dashboard.service.js";

describe("calculateAverageBand", () => {
  it("returns null for empty array", () => {
    expect(calculateAverageBand([])).toBeNull();
  });

  it("returns null when all entries are null or undefined", () => {
    expect(calculateAverageBand([null, undefined, null])).toBeNull();
  });

  it("calculates accurate average for valid scores", () => {
    expect(calculateAverageBand([6.0, 7.0, 8.0])).toBe(7.0);
  });

  it("rounds to one decimal place correctly", () => {
    // (6.0 + 6.5 + 7.0) / 3 = 19.5 / 3 = 6.5
    expect(calculateAverageBand([6.0, 6.5, 7.0])).toBe(6.5);

    // (6.0 + 6.0 + 7.0) / 3 = 19 / 3 = 6.333333333333333 -> 6.3
    expect(calculateAverageBand([6.0, 6.0, 7.0])).toBe(6.3);

    // (6.5 + 7.0 + 7.0) / 3 = 20.5 / 3 = 6.833333333333333 -> 6.8
    expect(calculateAverageBand([6.5, 7.0, 7.0])).toBe(6.8);
  });

  it("filters out null and undefined values before computing average", () => {
    expect(calculateAverageBand([null, 7.0, undefined, 8.0])).toBe(7.5);
  });
});

describe("getTeacherDashboard", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const studentId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("filters in the database and never loads answers or resultDetails", async () => {
    const classSpy = vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: new mongoose.Types.ObjectId(), students: [studentId] },
      ]),
    } as never);

    // getPendingWritingSubmissions: no writing exams → pending count 0.
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    const scoredChain = {
      select: vi.fn(() => scoredChain),
      lean: vi.fn().mockResolvedValue([{ scores: { overallBand: 7 } }]),
    };
    const recentChain = {
      select: vi.fn(() => recentChain),
      populate: vi.fn(() => recentChain),
      sort: vi.fn(() => recentChain),
      limit: vi.fn(() => recentChain),
      lean: vi.fn().mockResolvedValue([
        {
          _id: attemptId,
          studentId: { _id: studentId, fullName: "Alice", email: "alice@test.com" },
          examId: { _id: examId, title: "Mock 1" },
          submittedAt: new Date("2026-09-01"),
          scores: { overallBand: 7 },
          suspicious: false,
        },
      ]),
    };

    const recentFilter: Record<string, unknown>[] = [];
    vi.spyOn(AttemptModel, "find")
      .mockReturnValueOnce(scoredChain as never)
      .mockImplementationOnce((filter) => {
        recentFilter.push(filter as Record<string, unknown>);
        return recentChain as never;
      });

    const result = await getTeacherDashboard(teacherId, "teacher");

    expect(classSpy).toHaveBeenCalledWith({ teacherId });
    expect(result.totalClasses).toBe(1);
    expect(result.totalStudents).toBe(1);
    expect(result.averageScore).toBe(7);
    expect(result.pendingGradingCount).toBe(0);
    expect(result.recentSubmissions[0]).toMatchObject({
      attemptId: attemptId.toString(),
      studentName: "Alice",
      examTitle: "Mock 1",
      overallBand: 7,
    });

    expect(recentFilter[0].studentId).toEqual({ $in: [studentId] });
    expect(recentFilter[0].status).toEqual({ $in: ["submitted", "expired"] });
    expect(recentChain.select).toHaveBeenCalledWith(
      "_id studentId examId submittedAt scores suspicious examKind scoringMode skills totalPoints correctCount questionCount"
    );
  });
});
