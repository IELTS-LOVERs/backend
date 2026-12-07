import type { Request, Response } from "express";
import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { getSuspiciousReport } from "./anti-cheat.controller.js";
import { ExamEventModel } from "./exam-event.model.js";
import {
  evaluateSuspicious,
  computeAttemptRiskScore,
  getAttemptEvents,
  getSuspiciousAttempts,
  getTriageAttempts,
  logEvent,
  summarizeEvents,
} from "./anti-cheat.service.js";

afterEach(() => {
  graderScopeUtil.invalidateGraderScopeCache();
  vi.restoreAllMocks();
});

const thresholds = { tabSwitch: 5, fullscreenExit: 2, paste: 3 };

describe("computeAttemptRiskScore", () => {
  it("treats interruptions as noise but raises Paste combined with a Band spike", () => {
    const startedAt = new Date("2026-10-12T10:00:00.000Z");
    const submittedAt = new Date(+startedAt + 35 * 60_000);
    const signal = (type: string, second: number) => ({ type, timestamp: new Date(+startedAt + second * 1000) });
    const attempt = { skills: ["writing"], startedAt, submittedAt, durationMinutes: 60, overallBand: 8 };
    const noise = computeAttemptRiskScore({
      attempt, studentRollingBaseline: 6,
      events: [...Array.from({ length: 10 }, (_, second) => signal("INTERRUPTION", second)), signal("RELOAD", 10)],
    });
    expect(noise).toMatchObject({ riskScore: 0, riskTier: "low", suspicious: false });
    const compound = computeAttemptRiskScore({
      attempt, studentRollingBaseline: 6, events: [signal("PASTE", 5), signal("PASTE", 28)],
    });
    expect(compound.riskScore).toBeGreaterThanOrEqual(70);
    expect(compound.reasonTags).toEqual(expect.arrayContaining(["PASTE_WRITING_OR_LARGE", "SCORE_SPIKE"]));
  });
});

describe("evaluateSuspicious", () => {
  it("returns false when every counter is at zero", () => {
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 0, fullscreenExit: 0, paste: 0 }, thresholds)
    ).toBe(false);
  });

  it("stays below the tab switch threshold", () => {
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 4, fullscreenExit: 1, paste: 2 }, thresholds)
    ).toBe(false);
  });

  it("flags at the exact tab switch threshold", () => {
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 5, fullscreenExit: 0, paste: 0 }, thresholds)
    ).toBe(true);
  });

  it("flags above the fullscreen exit threshold", () => {
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 0, fullscreenExit: 3, paste: 0 }, thresholds)
    ).toBe(true);
  });

  it("flags at the exact paste threshold", () => {
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 0, fullscreenExit: 1, paste: 3 }, thresholds)
    ).toBe(true);
  });

  it("respects custom thresholds", () => {
    const custom = { tabSwitch: 10, fullscreenExit: 5, paste: 8 };

    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 9, fullscreenExit: 4, paste: 7 }, custom)
    ).toBe(false);
    expect(
      evaluateSuspicious({ tabSwitchOrBlur: 10, fullscreenExit: 0, paste: 0 }, custom)
    ).toBe(true);
  });
});

describe("summarizeEvents", () => {
  it("correctly counts and aggregates event categories", () => {
    const events = [
      { type: "TAB_SWITCH" },
      { type: "TAB_SWITCH" },
      { type: "WINDOW_BLUR" },
      { type: "FULLSCREEN_EXIT" },
      { type: "PASTE" },
      { type: "COPY" },
      { type: "RELOAD" },
      { type: "CONTEXT_MENU" },
    ];

    const summary = summarizeEvents(events, true);

    expect(summary.totalEvents).toBe(8);
    expect(summary.tabSwitchOrBlur).toBe(3);
    expect(summary.fullscreenExit).toBe(1);
    expect(summary.paste).toBe(1);
    expect(summary.copy).toBe(1);
    expect(summary.reload).toBe(1);
    expect(summary.contextMenu).toBe(1);
    expect(summary.suspicious).toBe(true);
  });

  it("handles empty event lists gracefully", () => {
    const summary = summarizeEvents([], false);

    expect(summary.totalEvents).toBe(0);
    expect(summary.tabSwitchOrBlur).toBe(0);
    expect(summary.fullscreenExit).toBe(0);
    expect(summary.paste).toBe(0);
    expect(summary.suspicious).toBe(false);
  });

  it("counts INTERRUPTION events separately", () => {
    const summary = summarizeEvents(
      [{ type: "INTERRUPTION" }, { type: "INTERRUPTION" }, { type: "TAB_SWITCH" }],
      false
    );

    expect(summary.interruption).toBe(2);
    expect(summary.tabSwitchOrBlur).toBe(1);
    expect(summary.totalEvents).toBe(3);
  });
});

describe("getSuspiciousAttempts", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  function mockEmptyScope(examIds: mongoose.Types.ObjectId[] = []) {
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(examIds.map((_id) => ({ _id }))),
      }),
    } as never);
  }

  it("scopes teacher query in MongoDB with .select() and sorts by total events", async () => {
    const ownedExamId = new mongoose.Types.ObjectId();
    const ownedAttemptId = new mongoose.Types.ObjectId();

    mockEmptyScope([ownedExamId]);

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([
        {
          _id: ownedAttemptId,
          examId: {
            _id: ownedExamId,
            title: "Owned Exam",
            createdBy: new mongoose.Types.ObjectId(teacherId),
          },
          studentId: { fullName: "Student One", email: "s1@test.com" },
          assignmentId: null,
          submittedAt: new Date("2026-09-18"),
        },
      ]),
    };

    let capturedQuery: Record<string, unknown> | undefined;
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((q) => {
      capturedQuery = q as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(ExamEventModel, "aggregate").mockResolvedValueOnce([
      { _id: { attemptId: ownedAttemptId, type: "TAB_SWITCH" }, count: 3 },
      { _id: { attemptId: ownedAttemptId, type: "PASTE" }, count: 1 },
    ] as never);

    const result = await getSuspiciousAttempts(teacherId, "teacher", 50);

    expect(capturedQuery?.$or).toEqual([{ examId: { $in: [ownedExamId] } }]);
    expect(mockFind.select).toHaveBeenCalledWith(
      "_id examId studentId assignmentId submittedAt updatedAt"
    );
    expect(result.total).toBe(1);
    expect(result.items[0].attemptId).toBe(ownedAttemptId.toString());
    expect(result.items[0].examTitle).toBe("Owned Exam");
    expect(result.items[0].totalEvents).toBe(4);
    expect(result.items[0].eventsByType).toEqual({ TAB_SWITCH: 3, PASTE: 1 });
  });

  it("includes suspicious attempts of class students even on unowned exams", async () => {
    const classStudentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: new mongoose.Types.ObjectId(), students: [classStudentId] },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([
        {
          _id: attemptId,
          examId: { _id: new mongoose.Types.ObjectId(), title: "Other Exam", createdBy: new mongoose.Types.ObjectId() },
          studentId: { fullName: "Class Student", email: "cs@test.com" },
          assignmentId: null,
          submittedAt: null,
        },
      ]),
    };

    let capturedQuery: Record<string, unknown> | undefined;
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((q) => {
      capturedQuery = q as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(ExamEventModel, "aggregate").mockResolvedValueOnce([
      { _id: { attemptId, type: "TAB_SWITCH" }, count: 6 },
    ] as never);

    const result = await getSuspiciousAttempts(teacherId, "teacher", 50);

    expect(capturedQuery?.$or).toEqual([{ studentId: { $in: [classStudentId] } }]);
    expect(result.total).toBe(1);
    expect(result.items[0].studentName).toBe("Class Student");
  });

  it("returns an empty report when nothing is suspicious", async () => {
    mockEmptyScope([new mongoose.Types.ObjectId()]);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    } as never);

    const result = await getSuspiciousAttempts(teacherId, "teacher", 50);
    expect(result).toEqual({ items: [], total: 0 });
  });

  function spyEmptyMongooseFind(model: { find: unknown }) {
    return vi.spyOn(model as typeof ExamModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
  }

  it("isolates grader scope via resolveGraderScope and ignores previously authored exams/classes", async () => {
    const inScopeStudentId = new mongoose.Types.ObjectId();
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      classIds: [new mongoose.Types.ObjectId()],
      studentIds: [inScopeStudentId],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    const examFindSpy = spyEmptyMongooseFind(ExamModel);
    const classFindSpy = spyEmptyMongooseFind(ClassModel);
    const assignmentFindSpy = spyEmptyMongooseFind(AssignmentModel);

    let capturedQuery: Record<string, unknown> | undefined;
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((q) => {
      capturedQuery = q as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([]),
      } as never;
    });

    await getSuspiciousAttempts(teacherId, "teacher", 50, "grader");

    expect(examFindSpy).not.toHaveBeenCalled();
    expect(classFindSpy).not.toHaveBeenCalled();
    expect(assignmentFindSpy).not.toHaveBeenCalled();
    expect(capturedQuery?.$or).toEqual([{ studentId: { $in: [inScopeStudentId] } }]);
  });

  it("returns empty without querying attempts when grader has no assigned students", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      classIds: [],
      studentIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    const examFindSpy = spyEmptyMongooseFind(ExamModel);
    const classFindSpy = spyEmptyMongooseFind(ClassModel);
    const assignmentFindSpy = spyEmptyMongooseFind(AssignmentModel);
    const attemptFindSpy = vi.spyOn(AttemptModel, "find");

    const result = await getSuspiciousAttempts(teacherId, "teacher", 50, "grader");

    expect(examFindSpy).not.toHaveBeenCalled();
    expect(classFindSpy).not.toHaveBeenCalled();
    expect(assignmentFindSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ items: [], total: 0 });
    expect(attemptFindSpy).not.toHaveBeenCalled();
  });
});

describe("getTriageAttempts & getSuspiciousReport grader scope isolation", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  function spyEmptyMongooseFind(model: { find: unknown }) {
    return vi.spyOn(model as typeof ExamModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
  }

  it("getTriageAttempts scopes grader strictly to resolveGraderScope.studentIds and never leaks authored exams", async () => {
    const inScopeStudentId = new mongoose.Types.ObjectId();
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      classIds: [new mongoose.Types.ObjectId()],
      studentIds: [inScopeStudentId],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    const examFindSpy = spyEmptyMongooseFind(ExamModel);
    spyEmptyMongooseFind(ClassModel);
    spyEmptyMongooseFind(AssignmentModel);

    let capturedFilter: { $and?: Array<Record<string, unknown>> } | undefined;
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((q) => {
      capturedFilter = q as { $and?: Array<Record<string, unknown>> };
      return {
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValue([]),
      } as never;
    });
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);

    const res = await getTriageAttempts(teacherId, "teacher", { limit: 20 }, "grader");

    expect(examFindSpy).not.toHaveBeenCalled();
    expect(capturedFilter?.$and).toEqual(
      expect.arrayContaining([{ $or: [{ studentId: { $in: [inScopeStudentId] } }] }])
    );
    expect(res.items).toEqual([]);
  });

  it("getTriageAttempts returns empty pagination when grader scope has no students", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      classIds: [],
      studentIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    const examFindSpy = spyEmptyMongooseFind(ExamModel);
    spyEmptyMongooseFind(ClassModel);
    spyEmptyMongooseFind(AssignmentModel);
    const attemptFindSpy = vi.spyOn(AttemptModel, "find");

    const res = await getTriageAttempts(teacherId, "teacher", { limit: 20 }, "grader");

    expect(examFindSpy).not.toHaveBeenCalled();
    expect(res.items).toEqual([]);
    expect(res.pagination.total).toBe(0);
    expect(attemptFindSpy).not.toHaveBeenCalled();
  });

  it("getSuspiciousReport controller propagates user.teacherMode so grader does not trigger ExamModel scope lookup", async () => {
    const inScopeStudentId = new mongoose.Types.ObjectId();
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      classIds: [new mongoose.Types.ObjectId()],
      studentIds: [inScopeStudentId],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    const examFindSpy = spyEmptyMongooseFind(ExamModel);
    spyEmptyMongooseFind(ClassModel);
    spyEmptyMongooseFind(AssignmentModel);

    let capturedFilter: { $and?: Array<Record<string, unknown>> } | undefined;
    vi.spyOn(AttemptModel, "find").mockImplementationOnce((q) => {
      capturedFilter = q as { $and?: Array<Record<string, unknown>> };
      return {
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValue([]),
      } as never;
    });
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);

    const jsonMock = vi.fn();
    const statusMock = vi.fn().mockReturnValue({ json: jsonMock });
    const req = {
      user: {
        id: teacherId,
        role: "teacher",
        email: "grader@example.com",
        accountTier: "free",
        teacherMode: "grader",
      },
      path: "/suspicious",
      query: { limit: 20 },
    } as unknown as Request;
    const res = { status: statusMock, json: jsonMock } as unknown as Response;

    await getSuspiciousReport(req, res);

    expect(statusMock).toHaveBeenCalledWith(200);
    expect(examFindSpy).not.toHaveBeenCalled();
    expect(capturedFilter?.$and).toEqual(
      expect.arrayContaining([{ $or: [{ studentId: { $in: [inScopeStudentId] } }] }])
    );
  });
});

describe("getAttemptEvents class-teacher access (BE-HIGH-02)", () => {
  it("allows teacher of student's class to view attempt events", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: { _id: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId() },
          assignmentId: null,
          suspicious: false,
        }),
      }),
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(ExamEventModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockResolvedValue([]),
    } as never);

    const res = await getAttemptEvents(attemptId.toString(), {
      id: teacherId,
      role: "teacher",
    });
    expect(res.attemptId).toBe(attemptId.toString());
  });
});

describe("logEvent server timestamp & status/expiry guards", () => {
  it("rejects events when attempt isSubmitting or expired past grace period", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      status: "in_progress",
      isSubmitting: true,
    } as never);

    await expect(
      logEvent(
        { attemptId: attemptId.toString(), type: "TAB_SWITCH" },
        studentId.toString()
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_ALREADY_SUBMITTED" });

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      status: "in_progress",
      isSubmitting: false,
      expiresAt: new Date(Date.now() - (EXAM_GRACE_PERIOD_SECONDS + 10) * 1000),
    } as never);

    await expect(
      logEvent(
        { attemptId: attemptId.toString(), type: "TAB_SWITCH" },
        studentId.toString()
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_EXPIRED" });
  });
  it("always stores a server timestamp and keeps the client one in metadata", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      status: "in_progress",
      suspicious: false,
    } as never);
    const createSpy = vi
      .spyOn(ExamEventModel, "create")
      .mockResolvedValueOnce({} as never);
    vi.spyOn(ExamEventModel, "countDocuments").mockResolvedValue(0 as never);

    const clientTimestamp = "2020-01-01T00:00:00.000Z";
    const before = Date.now();
    await logEvent(
      {
        attemptId: attemptId.toString(),
        type: "PASTE",
        timestamp: clientTimestamp,
        metadata: { extra: 1 },
      },
      studentId.toString()
    );
    const after = Date.now();

    const created = createSpy.mock.calls[0][0] as unknown as {
      timestamp: Date;
      metadata: Record<string, unknown>;
    };

    const storedTime = created.timestamp.getTime();
    expect(storedTime).toBeGreaterThanOrEqual(before);
    expect(storedTime).toBeLessThanOrEqual(after);
    expect(created.metadata.clientTimestamp).toBe(clientTimestamp);
    expect(created.metadata.extra).toBe(1);
  });
});

