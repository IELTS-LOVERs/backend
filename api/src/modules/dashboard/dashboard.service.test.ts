import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel } from "../users/user.model.js";
import { getAdminOperations, getTeacherIntelligence } from "./dashboard-intelligence.js";
import {
  calculateAverageBand,
  getAdminDashboard,
  getMaterialsSummary,
  getStudentDashboard,
  getTeacherDashboard,
} from "./dashboard.service.js";

vi.mock("../analytics/student-intelligence.js", () => ({
  getStudentIntelligence: vi.fn().mockResolvedValue({}),
}));
vi.mock("./dashboard-intelligence.js", () => ({
  getTeacherIntelligence: vi.fn().mockResolvedValue({}),
  getAdminOperations: vi.fn().mockResolvedValue({}),
}));

beforeEach(() => {
  vi.restoreAllMocks();
});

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

describe("getStudentDashboard", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const classId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const exam1Id = new mongoose.Types.ObjectId();
  const exam2Id = new mongoose.Types.ObjectId();
  const exam3Id = new mongoose.Types.ObjectId();
  const assign1Id = new mongoose.Types.ObjectId();
  const assign2Id = new mongoose.Types.ObjectId();
  const assign3Id = new mongoose.Types.ObjectId();

  it("computes averageBand via aggregate with ObjectId cast and excludes expired from upcomingAssignments", async () => {
    vi.spyOn(AttemptModel, "distinct").mockResolvedValueOnce([] as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([{ _id: classId }]),
    } as never);

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          _id: assign1Id,
          examId: { _id: exam1Id, title: "Not Started", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "T1" },
          classId: { _id: classId, name: "C1" },
          deadline: new Date(Date.now() + 86_400_000),
        },
        {
          _id: assign2Id,
          examId: { _id: exam2Id, title: "In Progress", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "T1" },
          classId: { _id: classId, name: "C1" },
          deadline: new Date(Date.now() + 86_400_000),
        },
        {
          _id: assign3Id,
          examId: { _id: exam3Id, title: "Past Deadline", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "T1" },
          classId: { _id: classId, name: "C1" },
          deadline: new Date(Date.now() - 86_400_000),
        },
      ]),
    } as never);

    const attemptFindChain = {
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    const attemptFindSpy = vi.spyOn(AttemptModel, "find").mockImplementation((filter) => {
      const f = filter as Record<string, unknown>;
      if ("$or" in f) {
        return {
          select: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue([
              {
                _id: new mongoose.Types.ObjectId(),
                assignmentId: assign2Id,
                examId: exam2Id,
                status: "in_progress",
                updatedAt: new Date(),
              },
            ]),
          }),
        } as never;
      }
      return attemptFindChain as never;
    });

    vi.spyOn(AttemptModel, "countDocuments")
      .mockResolvedValueOnce(1 as never) // inProgressCount
      .mockResolvedValueOnce(2 as never) // submittedCount
      .mockResolvedValueOnce(0 as never); // getMyAttempts total

    let capturedAggPipeline: Array<Record<string, unknown>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline) => {
      capturedAggPipeline = pipeline as unknown as Array<Record<string, unknown>>;
      return Promise.resolve([{ _id: null, averageBand: 6.833333 }]) as never;
    });

    const result = await getStudentDashboard(studentId);

    expect(result.averageBand).toBe(6.8);
    expect(result.assignedCount).toBe(1);
    expect(result.inProgressCount).toBe(1);
    expect(result.submittedCount).toBe(2);
    expect(result.upcomingAssignments.map((a) => a.id)).toEqual([
      assign1Id.toString(),
      assign2Id.toString(),
    ]);

    const matchStage = capturedAggPipeline[0].$match as Record<string, unknown>;
    expect(matchStage.studentId).toBeInstanceOf(mongoose.Types.ObjectId);
    expect((matchStage.studentId as mongoose.Types.ObjectId).toString()).toBe(studentId);
    expect(attemptFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: { $in: ["submitted", "expired"] } })
    );
  });
});

describe("getTeacherDashboard", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const studentId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const assignmentId = new mongoose.Types.ObjectId();

  it("uses getTeacherAttemptScope ($and/$or), bounded pending writing limit, and aggregate averageScore", async () => {
    const classSpy = vi.spyOn(ClassModel, "find").mockImplementation(() => {
      const chain = {
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            { _id: new mongoose.Types.ObjectId(), students: [studentId] },
          ]),
        }),
      };
      return chain as never;
    });

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: assignmentId }]),
      }),
    } as never);

    vi.spyOn(ExamModel, "find").mockImplementation((filter) => {
      const f = filter as Record<string, unknown>;
      if ("createdBy" in f) {
        return {
          select: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue([{ _id: examId }]),
          }),
        } as never;
      }
      // getPendingWritingSubmissions: no writing exams -> pending count 0
      return {
        select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
      } as never;
    });

    let capturedAvgPipeline: Array<Record<string, unknown>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline) => {
      capturedAvgPipeline = pipeline as unknown as Array<Record<string, unknown>>;
      return Promise.resolve([{ _id: null, averageBand: 7.0 }]) as never;
    });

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
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((filter) => {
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

    expect(recentFilter[0].status).toEqual({ $in: ["submitted", "expired"] });
    expect(recentFilter[0].$or).toEqual([
      { studentId: { $in: [studentId] } },
      { assignmentId: { $in: [assignmentId] } },
      { examId: { $in: [examId] } },
    ]);

    const avgMatch = (capturedAvgPipeline[0].$match as { $and: Array<Record<string, unknown>> })
      .$and;
    expect(avgMatch).toEqual([
      { status: { $in: ["submitted", "expired"] } },
      { "scores.overallBand": { $ne: null } },
      { $or: [{ examKind: "mock" }, { examKind: { $exists: false } }] },
      { scoringMode: { $ne: "raw" } },
      { "antiCheatReview.status": { $nin: ["confirmed_violation", "retake_required"] } },
      {
        $or: [
          { studentId: { $in: [studentId] } },
          { assignmentId: { $in: [assignmentId] } },
          { examId: { $in: [examId] } },
        ],
      },
    ]);

    expect(recentChain.select).toHaveBeenCalledWith(
      "_id studentId examId submittedAt scores suspicious examKind scoringMode skills totalPoints correctCount questionCount"
    );
  });

  it("short-circuits when teacher has empty scope and passes page:1, limit:5 to pending writing", async () => {
    vi.spyOn(ClassModel, "find").mockImplementation(() => ({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    }) as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ExamModel, "find").mockImplementation(() => ({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    }) as never);

    const aggSpy = vi.spyOn(AttemptModel, "aggregate");
    const findSpy = vi.spyOn(AttemptModel, "find");

    const result = await getTeacherDashboard(teacherId, "teacher");

    expect(result).toEqual({
      totalClasses: 0,
      totalStudents: 0,
      pendingGradingCount: 0,
      averageScore: null,
      recentSubmissions: [],
    });
    expect(aggSpy).not.toHaveBeenCalled();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it("passes page:1 and limit:5 into getPendingWritingSubmissions aggregate", async () => {
    const writingExamId = new mongoose.Types.ObjectId();
    vi.spyOn(ClassModel, "find").mockImplementation(() => ({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    }) as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([{ _id: writingExamId, createdBy: teacherId }]) }),
    } as never);

    const pipelines: Array<Array<Record<string, unknown>>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementation((pipeline) => {
      const p = pipeline as unknown as Array<Record<string, unknown>>;
      pipelines.push(p);
      if (p.some((stage) => "$facet" in stage)) {
        return Promise.resolve([{ metadata: [{ totalPending: 12 }], items: [] }]) as never;
      }
      return Promise.resolve([{ _id: null, averageBand: 6.5 }]) as never;
    });

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);

    const result = await getTeacherDashboard(teacherId, "admin");

    expect(result.pendingGradingCount).toBe(12);
    const pendingFacet = pipelines.find((p) => p.some((s) => "$facet" in s))!;
    const facetStage = pendingFacet.find((s) => "$facet" in s)!.$facet as {
      items: Array<Record<string, unknown>>;
    };
    expect(facetStage.items).toEqual(
      expect.arrayContaining([{ $skip: 0 }, { $limit: 5 }])
    );
  });
});

describe("getMaterialsSummary", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  it("scopes counts by createdBy / uploadedBy + confirmed for teachers and unscoped for admin", async () => {
    const examSpy = vi
      .spyOn(ExamModel, "countDocuments")
      .mockResolvedValueOnce(4 as never)
      .mockResolvedValueOnce(9 as never);
    const questionSpy = vi
      .spyOn(QuestionModel, "countDocuments")
      .mockResolvedValueOnce(15 as never);
    const collectionSpy = vi
      .spyOn(CollectionModel, "countDocuments")
      .mockResolvedValueOnce(3 as never);
    const mediaSpy = vi
      .spyOn(MediaModel, "countDocuments")
      .mockResolvedValueOnce(7 as never);

    const teacherRes = await getMaterialsSummary(teacherId, "teacher");
    expect(teacherRes).toEqual({
      examsCount: 4,
      practicesCount: 9,
      questionsCount: 15,
      collectionsCount: 3,
      mediaCount: 7,
    });
    expect(examSpy).toHaveBeenNthCalledWith(1, {
      createdBy: teacherId,
      $or: [{ kind: "mock" }, { kind: { $exists: false } }],
    });
    expect(examSpy).toHaveBeenNthCalledWith(2, {
      createdBy: teacherId,
      kind: "practice",
    });
    expect(questionSpy).toHaveBeenCalledWith({ createdBy: teacherId });
    expect(collectionSpy).toHaveBeenCalledWith({ createdBy: teacherId });
    expect(mediaSpy).toHaveBeenCalledWith({
      uploadedBy: teacherId,
      status: "confirmed",
    });

    vi.clearAllMocks();
    vi.spyOn(ExamModel, "countDocuments")
      .mockResolvedValueOnce(10 as never)
      .mockResolvedValueOnce(20 as never);
    vi.spyOn(QuestionModel, "countDocuments").mockResolvedValueOnce(30 as never);
    vi.spyOn(CollectionModel, "countDocuments").mockResolvedValueOnce(5 as never);
    vi.spyOn(MediaModel, "countDocuments").mockResolvedValueOnce(12 as never);

    const adminRes = await getMaterialsSummary("admin-1", "admin");
    expect(adminRes.examsCount).toBe(10);
    expect(QuestionModel.countDocuments).toHaveBeenCalledWith({});
    expect(CollectionModel.countDocuments).toHaveBeenCalledWith({});
    expect(MediaModel.countDocuments).toHaveBeenCalledWith({ status: "confirmed" });
  });
});

describe("getAdminDashboard", () => {
  it("adds operational health to the admin projection without building the teacher cockpit", async () => {
    vi.mocked(getTeacherIntelligence).mockClear();
    vi.mocked(getAdminOperations).mockClear();
    const adminId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: null, averageBand: 7.2 },
    ] as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);

    const userCountSpy = vi
      .spyOn(UserModel, "countDocuments")
      .mockResolvedValueOnce(50 as never) // totalUsers
      .mockResolvedValueOnce(4 as never) // pendingUsersCount
      .mockResolvedValueOnce(42 as never) // activeUsersCount
      .mockResolvedValueOnce(6 as never) // teachersCount
      .mockResolvedValueOnce(43 as never); // studentsCount
    const suspiciousSpy = vi
      .spyOn(AttemptModel, "countDocuments")
      .mockResolvedValueOnce(3 as never);

    const result = await getAdminDashboard(adminId);
    expect(getAdminOperations).toHaveBeenCalledOnce();
    expect(getTeacherIntelligence).not.toHaveBeenCalled();

    expect(result).toMatchObject({
      totalClasses: 0,
      totalStudents: 0,
      pendingGradingCount: 0,
      averageScore: 7.2,
      recentSubmissions: [],
      totalUsers: 50,
      pendingUsersCount: 4,
      activeUsersCount: 42,
      teachersCount: 6,
      studentsCount: 43,
      suspiciousAttemptsCount: 3,
    });
    expect(userCountSpy).toHaveBeenNthCalledWith(1, {});
    expect(userCountSpy).toHaveBeenNthCalledWith(2, { status: "pending" });
    expect(userCountSpy).toHaveBeenNthCalledWith(3, { status: "active" });
    expect(userCountSpy).toHaveBeenNthCalledWith(4, { role: "teacher" });
    expect(userCountSpy).toHaveBeenNthCalledWith(5, { role: "student" });
    expect(suspiciousSpy).toHaveBeenCalledWith({ suspicious: true });
  });
});
