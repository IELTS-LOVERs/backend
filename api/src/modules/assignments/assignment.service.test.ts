import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import * as analyticsService from "../analytics/analytics.service.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { AssignmentModel } from "./assignment.model.js";
import {
  bulkCreate,
  deleteAssignment,
  exportAssignmentCsv,
  getAssignmentById,
  getAssignmentProgress,
  getAssignmentsForTeacher,
  getMyAssignments,
  resolveSubmissionStatuses,
  selectAssignmentAttempt,
  updateAssignment,
} from "./assignment.service.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(analyticsService, "getAssignmentExamAnalytics").mockResolvedValue({
    bandDistribution: [], practiceDistribution: [], hardestQuestions: [],
  } as never);
  vi.spyOn(WritingReviewModel, "distinct").mockResolvedValue([] as never);
});

describe("resolveSubmissionStatuses", () => {
  it("returns nothing when the student has no attempts", () => {
    const statuses = resolveSubmissionStatuses([]);

    expect(statuses.size).toBe(0);
  });

  it("maps in-progress and expired attempts per exam", () => {
    const statuses = resolveSubmissionStatuses([
      { examId: "exam-1", status: "in_progress" },
      { examId: "exam-2", status: "expired" },
    ]);

    expect(statuses.get("exam-1")).toBe("in_progress");
    expect(statuses.get("exam-2")).toBe("expired");
  });

  it("prefers submitted over in_progress and expired", () => {
    const statuses = resolveSubmissionStatuses([
      { examId: "exam-1", status: "expired" },
      { examId: "exam-1", status: "in_progress" },
      { examId: "exam-1", status: "submitted" },
    ]);

    expect(statuses.get("exam-1")).toBe("submitted");
  });

  it("prefers in_progress over expired", () => {
    const statuses = resolveSubmissionStatuses([
      { examId: "exam-1", status: "expired" },
      { examId: "exam-1", status: "in_progress" },
    ]);

    expect(statuses.get("exam-1")).toBe("in_progress");
  });

  it("records submission status by assignmentId when provided", () => {
    const statuses = resolveSubmissionStatuses([
      { assignmentId: "assign-1", examId: "exam-1", status: "submitted" },
      { assignmentId: "assign-2", examId: "exam-1", status: "in_progress" },
    ]);

    expect(statuses.get("assign-1")).toBe("submitted");
    expect(statuses.get("assign-2")).toBe("in_progress");
    expect(statuses.get("exam-1")).toBe("submitted");
  });
});

describe("getAssignmentsForTeacher", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  it("filters by teacherId for teacher role", async () => {
    let capturedQuery: Record<string, unknown> | undefined;
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([{ _id: "a1" }]),
    };

    vi.spyOn(AssignmentModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([]),
    } as never);

    const result = await getAssignmentsForTeacher(teacherId, "teacher", {
      classId: "c1",
      page: 1,
      limit: 10,
    });

    expect(capturedQuery?.teacherId).toBe(teacherId);
    expect(capturedQuery?.classId).toBe("c1");
    expect(result.assignments).toHaveLength(1);
    expect(result.meta.totalPages).toBe(1);
  });

  it("does not filter by teacherId for admin role", async () => {
    let capturedQuery: Record<string, unknown> | undefined;
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };

    vi.spyOn(AssignmentModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getAssignmentsForTeacher("admin-id", "admin", {
      page: 1,
      limit: 20,
    });

    expect(capturedQuery?.teacherId).toBeUndefined();
  });

  it("returns real progress stats and string-normalized ids", async () => {
    const examId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const student1 = new mongoose.Types.ObjectId();
    const student2 = new mongoose.Types.ObjectId();
    const soloStudent = new mongoose.Types.ObjectId();
    const classAssignmentId = new mongoose.Types.ObjectId();
    const soloAssignmentId = new mongoose.Types.ObjectId();

    const makeDoc = (value: Record<string, unknown>) => ({
      ...value,
      toObject: () => value,
    });

    const classAssignment = makeDoc({
      _id: classAssignmentId,
      teacherId: new mongoose.Types.ObjectId(teacherId),
      examId: { _id: examId, title: "Mock Exam", kind: "mock" },
      classId: { _id: classId, name: "Class A", students: [student1, student2] },
      status: "active",
      assignedAt: new Date("2026-09-01"),
      deadline: null,
      maxAttempts: 1,
      shuffleQuestions: false,
      showScoreAfterSubmit: true,
    });
    const soloAssignment = makeDoc({
      _id: soloAssignmentId,
      teacherId: new mongoose.Types.ObjectId(teacherId),
      examId: { _id: examId, title: "Practice", kind: "practice" },
      classId: null,
      studentId: soloStudent,
      status: "active",
      assignedAt: new Date("2026-09-02"),
      deadline: null,
      maxAttempts: 1,
      shuffleQuestions: false,
      showScoreAfterSubmit: true,
    });

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([classAssignment, soloAssignment]),
    };
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce(mockFind as never);
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { assignmentId: classAssignmentId, studentId: student1, status: "submitted" },
        { assignmentId: classAssignmentId, studentId: student2, status: "in_progress" },
        { assignmentId: soloAssignmentId, studentId: soloStudent, status: "submitted" },
      ]),
    } as never);

    const result = await getAssignmentsForTeacher(teacherId, "teacher", {
      page: 1,
      limit: 10,
    });

    expect(result.assignments).toHaveLength(2);
    expect(result.assignments[0]).toMatchObject({
      id: classAssignmentId.toString(),
      examId: examId.toString(),
      classId: classId.toString(),
      examTitle: "Mock Exam",
      className: "Class A",
      stats: { assigned: 2, submitted: 1, inProgress: 1 },
    });
    expect(result.assignments[1]).toMatchObject({
      id: soloAssignmentId.toString(),
      examId: examId.toString(),
      classId: null,
      stats: { assigned: 1, submitted: 1, inProgress: 0 },
    });
  });

  it("passes the examId filter down to the database query", async () => {
    const requestedExamId = new mongoose.Types.ObjectId();
    let capturedQuery: Record<string, unknown> | undefined;

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: requestedExamId, kind: "mock" }]),
      }),
    } as never);
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(AssignmentModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getAssignmentsForTeacher(teacherId, "teacher", {
      examId: requestedExamId.toString(),
      kind: "mock",
      page: 1,
      limit: 10,
    });

    expect(capturedQuery?.examId).toBe(requestedExamId);
  });

  it("filters by status, populates student targetLabel, counts expired as submitted, and returns totalPages: 1 when empty", async () => {
    const soloStudentId = new mongoose.Types.ObjectId();
    const assignId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    let capturedQuery: Record<string, unknown> | undefined;

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([
        {
          _id: assignId,
          teacherId: new mongoose.Types.ObjectId(teacherId),
          examId: { _id: examId, title: "Mock", kind: "mock" },
          classId: null,
          studentId: { _id: soloStudentId, fullName: "Nguyen Van A", email: "a@test.com" },
          status: "archived",
          assignedAt: new Date("2026-09-01"),
          deadline: null,
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
      ]),
    };
    vi.spyOn(AssignmentModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { assignmentId: assignId, studentId: soloStudentId, status: "expired" },
      ]),
    } as never);

    const res = await getAssignmentsForTeacher(teacherId, "teacher", {
      status: "archived",
      page: 1,
      limit: 10,
    });

    expect(capturedQuery?.status).toBe("archived");
    expect(res.assignments[0].targetLabel).toBe("Nguyen Van A");
    expect(res.assignments[0].studentId).toBe(soloStudentId.toString());
    expect(res.assignments[0].stats).toEqual({ assigned: 1, submitted: 1, inProgress: 0 });

    // Empty result -> totalPages: 1
    vi.spyOn(AssignmentModel, "distinct").mockResolvedValueOnce([] as never);
    const emptyRes = await getAssignmentsForTeacher(teacherId, "teacher", {
      kind: "mock",
      page: 1,
      limit: 10,
    });
    expect(emptyRes.assignments).toEqual([]);
    expect(emptyRes.meta.totalPages).toBe(1);
  });
});

describe("getAssignmentProgress", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const assignmentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when assignment does not exist", async () => {
    // Make findById chainable with 2 populates and resolve to null
    vi.spyOn(AssignmentModel, "findById").mockReturnValue({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue(null),
      }),
    } as never);

    await expect(
      getAssignmentProgress(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ForbiddenError when teacher does not own the assignment", async () => {
    const mockAssignment = {
      _id: assignmentId,
      teacherId: new mongoose.Types.ObjectId(), // different teacher
      examId: { _id: examId, title: "IELTS Exam" },
      classId: { _id: classId, name: "IELTS A", code: "IELTA" },
    };

    vi.spyOn(AssignmentModel, "findById").mockReturnValue({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue(mockAssignment),
      }),
    } as never);

    await expect(
      getAssignmentProgress(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(ForbiddenError);
  });

  it("calculates overview and student statuses correctly for class assignments", async () => {
    const s1Id = new mongoose.Types.ObjectId();
    const s2Id = new mongoose.Types.ObjectId();
    const s3Id = new mongoose.Types.ObjectId();

    const mockAssignment = {
      _id: assignmentId,
      teacherId,
      examId: { _id: examId, title: "Mock Exam" },
      classId: { _id: classId, name: "Class 1", code: "CLS1" },
      deadline: new Date(Date.now() + 86_400_000),
    };

    vi.spyOn(AssignmentModel, "findById").mockReturnValue({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue(mockAssignment),
      }),
    } as never);

    vi.spyOn(ClassModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        students: [
          { _id: s1Id, fullName: "Student One", email: "s1@test.com" },
          { _id: s2Id, fullName: "Student Two", email: "s2@test.com" },
          { _id: s3Id, fullName: "Student Three", email: "s3@test.com" },
        ],
      }),
    } as never);

    const attempts = [
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: s1Id,
        examId,
        assignmentId,
        status: "submitted",
        scores: { overallBand: 7.5 },
        submittedAt: new Date("2026-09-18T00:00:00Z"),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: s2Id,
        examId,
        assignmentId,
        status: "in_progress",
        createdAt: new Date("2026-09-18T01:00:00Z"),
      },
    ];

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(attempts),
      }),
    } as never);

    const result = await getAssignmentProgress(
      assignmentId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result.assignment.id).toBe(assignmentId.toString());
    expect(result.assignment.examId).toBe(examId.toString());
    expect(result.assignment.examTitle).toBe("Mock Exam");
    expect(result.assignment.class?.name).toBe("Class 1");

    expect(result.overview.totalStudents).toBe(3);
    expect(result.overview.submittedCount).toBe(1);
    expect(result.overview.inProgressCount).toBe(1);
    expect(result.overview.notStartedCount).toBe(1);
    expect(result.overview.averageBand).toBe(7.5);

    expect(result.students).toHaveLength(3);
    expect(result.students[0].attemptId).toBe(attempts[0]._id.toString());
    expect(result.students[0].status).toBe("submitted");
    expect(result.students[0].scores?.overallBand).toBe(7.5);
    expect(result.students[1].attemptId).toBe(attempts[1]._id.toString());
    expect(result.students[1].status).toBe("in_progress");
    expect(result.students[2].attemptId).toBeNull();
    expect(result.students[2].status).toBe("not_started");
  });

  it("returns examSkills, maxAttempts, status, filters strictly by assignmentId, and counts timeout-finalized expired attempts", async () => {
    const s1Id = new mongoose.Types.ObjectId();
    const s2Id = new mongoose.Types.ObjectId();
    const expiredAttemptId = new mongoose.Types.ObjectId();
    let capturedFilter: Record<string, unknown> | undefined;

    vi.spyOn(AssignmentModel, "findById").mockReturnValue({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: assignmentId,
          teacherId,
          examId: {
            _id: examId,
            title: "Full Mock",
            sections: [{ skill: "reading" }, { skill: "listening" }],
          },
          classId: { _id: classId, name: "Class 2", code: "CLS2" },
          deadline: new Date(Date.now() - 10_000),
          maxAttempts: 3,
          status: "archived",
        }),
      }),
    } as never);

    vi.spyOn(ClassModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        students: [
          { _id: s1Id, fullName: "S1", email: "s1@test.com" },
          { _id: s2Id, fullName: "S2", email: "s2@test.com" },
        ],
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockImplementationOnce((filter) => {
      capturedFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            {
              _id: expiredAttemptId,
              studentId: s1Id,
              examId,
              assignmentId,
              status: "expired",
              scores: { overallBand: 6.5 },
              submittedAt: new Date("2026-09-19T00:00:00Z"),
            },
          ]),
        }),
      } as never;
    });

    const result = await getAssignmentProgress(
      assignmentId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(capturedFilter?.assignmentId).toEqual(assignmentId);
    expect(result.assignment.examSkills).toEqual(["listening", "reading"]);
    expect(result.assignment.maxAttempts).toBe(3);
    expect(result.assignment.status).toBe("archived");
    // s1 has an auto-finalized expired attempt (attemptId != null), s2 never started past deadline
    expect(result.students[0].attemptId).toBe(expiredAttemptId.toString());
    expect(result.students[0].status).toBe("expired");
    expect(result.students[1].attemptId).toBeNull();
    expect(result.students[1].status).toBe("expired");
    expect(result.overview.submittedCount).toBe(1);
    expect(result.overview.averageBand).toBe(6.5);
  });
});

describe("selectAssignmentAttempt", () => {
  it("returns null when there are no candidates", () => {
    expect(selectAssignmentAttempt([])).toBeNull();
  });

  it("prefers an in-progress attempt over a submitted one", () => {
    const result = selectAssignmentAttempt([
      { status: "submitted", submittedAt: new Date("2026-09-20") },
      { status: "in_progress" },
    ]);

    expect(result?.status).toBe("in_progress");
  });

  it("returns the most recently submitted attempt when none are in progress", () => {
    const result = selectAssignmentAttempt([
      { status: "submitted", submittedAt: new Date("2026-09-01") },
      { status: "submitted", submittedAt: new Date("2026-09-30") },
    ]);

    expect(result?.submittedAt).toEqual(new Date("2026-09-30"));
  });

  it("ignores expired attempts when a submitted one exists", () => {
    const result = selectAssignmentAttempt([
      { status: "expired" },
      { status: "submitted", submittedAt: new Date("2026-09-15") },
    ]);

    expect(result?.status).toBe("submitted");
  });
});

describe("getMyAssignments enrichment", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const assignmentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();

  it("returns enriched cards with teacher, class, attempt and scores", async () => {
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([{ _id: classId }]),
    } as never);

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          _id: assignmentId,
          examId: { _id: examId, title: "Mock Exam", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "Teacher A" },
          classId: { _id: classId, name: "Class A" },
          deadline: new Date("2026-10-01"),
        },
      ]),
    };
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce(mockFind as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            _id: attemptId,
            assignmentId,
            examId,
            status: "submitted",
            scores: { overallBand: 7 },
            submittedAt: new Date("2026-09-20"),
          },
        ]),
      }),
    } as never);

    const result = await getMyAssignments(studentId);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: assignmentId.toString(),
      examTitle: "Mock Exam",
      durationMinutes: 60,
      teacherName: "Teacher A",
      className: "Class A",
      attemptId: attemptId.toString(),
      scores: { overallBand: 7 },
      submissionStatus: "submitted",
    });
  });

  it("returns null attempt data and a personal class when nothing matches", async () => {
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([]),
    } as never);

    const mockFind = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          _id: assignmentId,
          examId: { _id: examId, title: "Solo Exam", durationMinutes: 45 },
          teacherId: { _id: teacherId, fullName: "Teacher B" },
          classId: null,
          deadline: null,
        },
      ]),
    };
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce(mockFind as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const result = await getMyAssignments(studentId);

    expect(result[0].teacherName).toBe("Teacher B");
    expect(result[0].className).toBeNull();
    expect(result[0].attemptId).toBeNull();
    expect(result[0].scores).toBeNull();
    expect(result[0].submissionStatus).toBe("not_started");
  });

  it("isolates duplicate-exam assignments by assignmentId, picks retake in_progress consistently, and supports legacy fallback", async () => {
    const assign1 = new mongoose.Types.ObjectId();
    const assign2 = new mongoose.Types.ObjectId();
    const assign3 = new mongoose.Types.ObjectId();
    const legacyExamId = new mongoose.Types.ObjectId();
    const inProgressId = new mongoose.Types.ObjectId();
    const submittedId = new mongoose.Types.ObjectId();
    const legacyAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([{ _id: classId }]),
    } as never);

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          _id: assign1,
          examId: { _id: examId, title: "Same Exam 1", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "Teacher A" },
          classId: { _id: classId, name: "Class A" },
          deadline: null,
        },
        {
          _id: assign2,
          examId: { _id: examId, title: "Same Exam 2", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "Teacher A" },
          classId: { _id: classId, name: "Class A" },
          deadline: null,
        },
        {
          _id: assign3,
          examId: { _id: legacyExamId, title: "Legacy Exam", durationMinutes: 60 },
          teacherId: { _id: teacherId, fullName: "Teacher A" },
          classId: { _id: classId, name: "Class A" },
          deadline: null,
        },
      ]),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: submittedId,
            assignmentId: assign1,
            examId,
            status: "submitted",
            scores: { overallBand: 7 },
            submittedAt: new Date("2026-09-20"),
          },
          {
            _id: inProgressId,
            assignmentId: assign1,
            examId,
            status: "in_progress",
            updatedAt: new Date("2026-09-21"),
          },
          {
            _id: legacyAttemptId,
            examId: legacyExamId,
            status: "submitted",
            scores: { overallBand: 6.5 },
            submittedAt: new Date("2026-09-19"),
          },
        ]),
      }),
    } as never);

    const result = await getMyAssignments(studentId);

    // assign1: multi-attempt retake prefers in_progress for BOTH attemptId and submissionStatus
    expect(result[0].attemptId).toBe(inProgressId.toString());
    expect(result[0].submissionStatus).toBe("in_progress");
    expect(result[0].scores).toBeNull();

    // assign2: same examId must NOT leak assign1's attempts
    expect(result[1].attemptId).toBeNull();
    expect(result[1].submissionStatus).toBe("not_started");

    // assign3: legacy attempt without assignmentId still resolves via fallback
    expect(result[2].attemptId).toBe(legacyAttemptId.toString());
    expect(result[2].submissionStatus).toBe("submitted");
    expect(result[2].scores).toEqual({ overallBand: 6.5 });
  });
});

describe("getAssignmentById", () => {
  const assignmentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when the assignment does not exist", async () => {
    vi.spyOn(AssignmentModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          populate: vi.fn().mockResolvedValue(null),
        }),
      }),
    } as never);

    await expect(
      getAssignmentById(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ForbiddenError for a non-owner teacher", async () => {
    vi.spyOn(AssignmentModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          populate: vi.fn().mockResolvedValue({
            _id: assignmentId,
            teacherId: { _id: new mongoose.Types.ObjectId(), fullName: "Other" },
            examId: { _id: examId, title: "E", durationMinutes: 60, status: "published" },
            classId: null,
            status: "active",
            assignedAt: new Date(),
          }),
        }),
      }),
    } as never);

    await expect(
      getAssignmentById(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(ForbiddenError);
  });

  it("serializes the assignment detail for the owner", async () => {
    vi.spyOn(AssignmentModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          populate: vi.fn().mockResolvedValue({
            _id: assignmentId,
            teacherId: { _id: teacherId, fullName: "Teacher A" },
            examId: { _id: examId, title: "E", durationMinutes: 60, status: "published" },
            classId: { _id: classId, name: "Class A", code: "ABC123" },
            status: "active",
            deadline: new Date("2026-10-01"),
            assignedAt: new Date("2026-09-01"),
          }),
        }),
      }),
    } as never);

    const result = await getAssignmentById(
      assignmentId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result.id).toBe(assignmentId.toString());
    expect(result.exam).toEqual({
      id: examId.toString(),
      title: "E",
      durationMinutes: 60,
      status: "published",
    });
    expect(result.class).toEqual({ id: classId.toString(), name: "Class A", code: "ABC123" });
    expect(result.teacher).toEqual({ id: teacherId.toString(), fullName: "Teacher A" });
    expect(result.status).toBe("active");
  });
});

describe("updateAssignment", () => {
  const assignmentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when the assignment does not exist", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce(null as never);

    await expect(
      updateAssignment(assignmentId.toString(), teacherId.toString(), "teacher", {
        status: "archived",
      })
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ForbiddenError for a non-owner teacher", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      teacherId: new mongoose.Types.ObjectId(),
      status: "active",
      save: vi.fn(),
    } as never);

    await expect(
      updateAssignment(assignmentId.toString(), teacherId.toString(), "teacher", {
        status: "archived",
      })
    ).rejects.toThrow(ForbiddenError);
  });

  it("updates the deadline and status for the owner", async () => {
    const newDeadline = new Date("2026-12-01T00:00:00.000Z");
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      teacherId,
      status: "active",
    } as never);
    const updateSpy = vi
      .spyOn(AssignmentModel, "findByIdAndUpdate")
      .mockResolvedValueOnce({
        _id: assignmentId,
        teacherId,
        status: "archived",
        deadline: newDeadline,
      } as never);

    const result = await updateAssignment(assignmentId.toString(), teacherId.toString(), "teacher", {
      deadline: "2026-12-01T00:00:00.000Z",
      status: "archived",
    });

    expect(result.status).toBe("archived");
    expect(result.deadline).toEqual(newDeadline);
    expect(updateSpy).toHaveBeenCalledWith(
      assignmentId.toString(),
      { $set: { deadline: newDeadline, status: "archived" } },
      { returnDocument: "after", runValidators: true }
    );
  });

  it("clears the deadline when null is passed", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      teacherId,
      status: "active",
      deadline: new Date("2026-12-01T00:00:00.000Z"),
    } as never);
    const updateSpy = vi
      .spyOn(AssignmentModel, "findByIdAndUpdate")
      .mockResolvedValueOnce({
        _id: assignmentId,
        teacherId,
        status: "active",
        deadline: undefined,
      } as never);

    const result = await updateAssignment(assignmentId.toString(), teacherId.toString(), "teacher", {
      deadline: null,
    });

    expect(result).toEqual({
      id: assignmentId.toString(),
      deadline: null,
      status: "active",
    });
    expect(updateSpy).toHaveBeenCalledWith(
      assignmentId.toString(),
      { $unset: { deadline: 1 } },
      { returnDocument: "after", runValidators: true }
    );
  });
});

describe("deleteAssignment", () => {
  const assignmentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when the assignment does not exist", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce(null as never);

    await expect(
      deleteAssignment(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(NotFoundError);
  });

  it("throws BadRequestError when students are still working on it", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      teacherId,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);

    await expect(
      deleteAssignment(assignmentId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(BadRequestError);
  });

  it("deletes the assignment for the owner when no active attempts exist", async () => {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      teacherId,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    const deleteSpy = vi
      .spyOn(AssignmentModel, "deleteOne")
      .mockResolvedValueOnce({ acknowledged: true, deletedCount: 1 } as never);

    const result = await deleteAssignment(
      assignmentId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result.message).toBe("Đã xóa bài tập thành công");
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });
});

describe("exportAssignmentCsv", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const assignmentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();

  it("renders a CSV row with scores and suspicious flag", async () => {
    vi.spyOn(AssignmentModel, "findById").mockReturnValue({
      populate: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: assignmentId,
          teacherId,
          examId: { _id: examId, title: "Mock Exam" },
          classId: { _id: classId, name: "Class 1", code: "CLS1" },
          deadline: new Date("2026-10-01"),
        }),
      }),
    } as never);

    vi.spyOn(ClassModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        students: [
          { _id: studentId, fullName: "Student One", email: "s1@test.com" },
        ],
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            studentId,
            examId,
            assignmentId,
            status: "submitted",
            suspicious: true,
            scores: { listeningBand: 6.5, overallBand: 6.5 },
            submittedAt: new Date("2026-09-18T00:00:00Z"),
          },
        ]),
      }),
    } as never);

    const csv = await exportAssignmentCsv(
      assignmentId.toString(),
      teacherId.toString(),
      "teacher"
    );
    const lines = csv.split("\n");

    expect(lines[0]).toBe(
      "Student,Email,Status,Listening,Reading,Writing,Overall,SubmittedAt,Suspicious"
    );
    expect(lines[1]).toContain("Student One");
    expect(lines[1]).toContain("s1@test.com");
    expect(lines[1]).toContain("6.5");
    expect(lines[1].endsWith(",yes")).toBe(true);
  });
});

describe("bulkCreate", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const class1Id = new mongoose.Types.ObjectId();
  const class2Id = new mongoose.Types.ObjectId();

  it("deduplicates classIds, validates ownership, and inserts assignments via insertMany", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: class1Id, teacherId },
          { _id: class2Id, teacherId },
        ]),
      }),
    } as never);

    let insertedDocs: Array<Record<string, unknown>> = [];
    vi.spyOn(AssignmentModel, "insertMany").mockImplementationOnce((docs: unknown) => {
      insertedDocs = docs as Array<Record<string, unknown>>;
      return Promise.resolve(
        insertedDocs.map((doc) => ({
          _id: new mongoose.Types.ObjectId(),
          ...doc,
        }))
      ) as never;
    });

    const result = await bulkCreate(
      {
        examId: examId.toString(),
        classIds: [class1Id.toString(), class2Id.toString(), class1Id.toString()],
        maxAttempts: 2,
        shuffleQuestions: true,
        showScoreAfterSubmit: false,
      },
      teacherId.toString(),
      "teacher"
    );

    expect(result.createdCount).toBe(2);
    expect(result.assignments).toHaveLength(2);
    expect(insertedDocs).toHaveLength(2);
    expect(result.assignments[0]).toMatchObject({
      examId: examId.toString(),
      classId: class1Id.toString(),
      maxAttempts: 2,
      shuffleQuestions: true,
      showScoreAfterSubmit: false,
    });
  });

  it("rejects practice exams, missing classes, and classes owned by another teacher", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "practice",
    } as never);
    await expect(
      bulkCreate(
        {
          examId: examId.toString(),
          classIds: [class1Id.toString()],
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toMatchObject({ errorCode: "PRACTICE_NOT_ASSIGNABLE" });

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: class1Id, teacherId }]),
      }),
    } as never);
    await expect(
      bulkCreate(
        {
          examId: examId.toString(),
          classIds: [class1Id.toString(), class2Id.toString()],
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toThrow(NotFoundError);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: class1Id, teacherId: new mongoose.Types.ObjectId() },
        ]),
      }),
    } as never);
    await expect(
      bulkCreate(
        {
          examId: examId.toString(),
          classIds: [class1Id.toString()],
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toThrow(ForbiddenError);
  });
});
