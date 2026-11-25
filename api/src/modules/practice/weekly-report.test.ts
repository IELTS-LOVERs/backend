import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import {
  exportWeeklyReportCsv,
  getClassWeeklyReport,
  type WeeklyReportResponse,
} from "./weekly-report.js";

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("weekly-report", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const otherTeacherId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();
  const s1 = new mongoose.Types.ObjectId();
  const s2 = new mongoose.Types.ObjectId();

  function mockClassFind(cls: unknown) {
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce(cls),
        }),
      }),
    } as never);
  }

  it("validates classId format, class existence, and teacher ownership", async () => {
    await expect(
      getClassWeeklyReport({ id: teacherId.toString(), role: "teacher" }, "invalid-id")
    ).rejects.toThrow(BadRequestError);

    mockClassFind(null);
    await expect(
      getClassWeeklyReport({ id: teacherId.toString(), role: "teacher" }, classId.toString())
    ).rejects.toThrow(NotFoundError);

    mockClassFind({
      _id: classId,
      name: "C1",
      code: "C1",
      teacherId: otherTeacherId,
      students: [],
    });
    await expect(
      getClassWeeklyReport({ id: teacherId.toString(), role: "teacher" }, classId.toString())
    ).rejects.toThrow(ForbiddenError);
  });

  it("trims studentIdFilter, handles individual + class assignments, and computes completion & bands", async () => {
    const classAssignId = new mongoose.Types.ObjectId();
    const soloAssignId = new mongoose.Types.ObjectId();

    mockClassFind({
      _id: classId,
      name: "IELTS Pro",
      code: "IP01",
      teacherId: otherTeacherId, // admin bypasses ownership check
      students: [
        { _id: s1, fullName: "Student 1", email: "s1@test.com" },
        { _id: s2, fullName: "Student 2", email: "s2@test.com" },
      ],
    });

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: classAssignId, classId, deadline: new Date("2026-10-21T10:00:00Z") },
          { _id: soloAssignId, studentId: s1, deadline: new Date("2026-10-22T10:00:00Z") },
        ]),
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s1,
              status: "expired",
              assignmentId: classAssignId,
              submittedAt: new Date("2026-10-20T03:00:00Z"),
              examKind: "mock",
              scores: { overallBand: 7.0 },
            },
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s1,
              status: "submitted",
              submittedAt: new Date("2026-10-20T05:00:00Z"),
              examKind: "practice",
              skills: ["writing"],
              scores: {},
              totalPoints: 0,
            },
          ]),
        }),
      }),
    } as never);

    const report = await getClassWeeklyReport(
      { id: teacherId.toString(), role: "admin" },
      classId.toString(),
      "2026-10-19",
      `  ${s1.toString()}  `
    );

    expect(report.students).toHaveLength(1);
    expect(report.students[0].student.id).toBe(s1.toString());
    expect(report.students[0].assignmentsDue).toBe(2);
    expect(report.students[0].assignmentsCompleted).toBe(1);
    expect(report.students[0].completionRate).toBe(0.5);
    expect(report.students[0].practiceAccuracy).toBeNull();
    expect(report.students[0].mockAverageBand).toBe(7);
    expect(report.totals).toEqual({
      students: 1,
      assignmentsDue: 2,
      assignmentsCompleted: 1,
      completionRate: 0.5,
    });
  });

  it("exports CSV with Vietnamese headers, L/R vs W cells, em-dash placeholders, and formula escaping", () => {
    const report: WeeklyReportResponse = {
      class: { id: "c1", name: "C1", code: "C1" },
      week: { from: "2026-10-19", to: "2026-10-25", timezone: "Asia/Ho_Chi_Minh" },
      students: [
        {
          student: { id: "s1", fullName: "=cmd|' /C calc'!A0" },
          days: [
            { date: "2026-10-19", status: "both", listening: 2, reading: 1, writing: 1, practiceCount: 3, mockCount: 0 },
            { date: "2026-10-20", status: "none", listening: 0, reading: 0, writing: 2, practiceCount: 2, mockCount: 0 },
            { date: "2026-10-21", status: "none", listening: 0, reading: 0, writing: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-22", status: "none", listening: 0, reading: 0, writing: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-23", status: "none", listening: 0, reading: 0, writing: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-24", status: "none", listening: 0, reading: 0, writing: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-25", status: "none", listening: 0, reading: 0, writing: 0, practiceCount: 0, mockCount: 0 },
          ],
          assignmentsDue: 0,
          assignmentsCompleted: 0,
          completionRate: null,
          practiceAttempts: 5,
          practiceAccuracy: null,
          mockAverageBand: null,
        },
      ],
      totals: { students: 1, assignmentsDue: 0, assignmentsCompleted: 0, completionRate: null },
    };

    const csv = exportWeeklyReportCsv(report);
    const lines = csv.split("\n");

    expect(lines[0]).toContain("Học sinh,Thứ 2,Thứ 3");
    expect(lines[1]).toContain("'=cmd|' /C calc'!A0");
    expect(lines[1]).toContain("L2/R1,W2,,,,,,0,0,—,5,—,—");
  });
});
