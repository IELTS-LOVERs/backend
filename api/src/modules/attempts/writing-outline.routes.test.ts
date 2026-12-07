import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { ClassModel } from "../classes/class.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { getAttemptForGrading } from "../grading/grading.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { AttemptModel } from "./attempt.model.js";
import { UpsertWritingOutlineSchema } from "./attempt.validation.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function mockAuthUser(role: "student" | "teacher" | "admin", id?: mongoose.Types.ObjectId) {
  const userId = id ?? new mongoose.Types.ObjectId();
  const user = {
    _id: userId,
    email: `${role}@example.com`,
    role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: role === "student" ? "sess-outline" : undefined,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValueOnce({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return {
    user,
    token: signAccessToken(user, role === "student" ? "sess-outline" : undefined),
  };
}

describe("AttemptModel writingOutlines & writingTelemetry defaults", () => {
  it("registers schema paths and leaves writingOutlines and writingTelemetry undefined on new/legacy attempts", async () => {
    expect(AttemptModel.schema.path("writingOutlines")).toBeDefined();
    expect(AttemptModel.schema.path("writingTelemetry")).toBeDefined();

    const doc = new AttemptModel({
      examId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    await expect(doc.validate()).resolves.toBeUndefined();
    expect(doc.writingOutlines).toBeUndefined();
    expect(doc.writingTelemetry).toBeUndefined();
  });
});

describe("UpsertWritingOutlineSchema", () => {
  const attemptId = new mongoose.Types.ObjectId().toString();
  const qId = new mongoose.Types.ObjectId().toString();

  it("rejects mismatched task vs payload (task=1 with task2 or task=2 with task1)", () => {
    const mismatch1 = UpsertWritingOutlineSchema.safeParse({
      params: { id: attemptId },
      body: {
        questionId: qId,
        task: 1,
        task2: { position: "Agree" },
      },
    });
    expect(mismatch1.success).toBe(false);

    const mismatch2 = UpsertWritingOutlineSchema.safeParse({
      params: { id: attemptId },
      body: {
        questionId: qId,
        task: 2,
        task1: { overview: "Overall increase" },
      },
    });
    expect(mismatch2.success).toBe(false);
  });

  it("enforces max lengths and array caps (bodyGroups <= 3, paragraphs <= 3)", () => {
    expect(
      UpsertWritingOutlineSchema.safeParse({
        params: { id: attemptId },
        body: {
          questionId: qId,
          task: 1,
          task1: {
            bodyGroups: [
              { label: "G1", details: "d1" },
              { label: "G2", details: "d2" },
              { label: "G3", details: "d3" },
              { label: "G4", details: "d4" },
            ],
          },
        },
      }).success
    ).toBe(false);

    expect(
      UpsertWritingOutlineSchema.safeParse({
        params: { id: attemptId },
        body: {
          questionId: qId,
          task: 2,
          task2: {
            paragraphs: [{ point: "1" }, { point: "2" }, { point: "3" }, { point: "4" }],
          },
        },
      }).success
    ).toBe(false);
  });

  it("accepts valid Task 1 and Task 2 outlines", () => {
    expect(
      UpsertWritingOutlineSchema.safeParse({
        params: { id: attemptId },
        body: {
          questionId: qId,
          task: 1,
          task1: {
            diagramAbout: "Energy production in France",
            overview: "Nuclear rose sharply",
            bodyGroups: [{ label: "Nuclear & Coal", details: "1990-2000" }],
          },
        },
      }).success
    ).toBe(true);

    expect(
      UpsertWritingOutlineSchema.safeParse({
        params: { id: attemptId },
        body: {
          questionId: qId,
          task: 2,
          task2: {
            position: "Balanced view",
            organisation: "counter_argument",
            paragraphs: [
              {
                point: "Remote work saves time",
                explanation: "No commute",
                example: "2 hours saved daily",
                link: "Boosts wellbeing",
              },
            ],
          },
        },
      }).success
    ).toBe(true);
  });
});

describe("PATCH /api/attempts/:id/writing-outline", () => {
  it("rejects non-student roles with 403", async () => {
    const { token } = mockAuthUser("teacher");
    const res = await fetch(
      `${baseUrl}/api/attempts/${new mongoose.Types.ObjectId().toString()}/writing-outline`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          questionId: new mongoose.Types.ObjectId().toString(),
          task: 1,
          task1: { overview: "Overall" },
        }),
      }
    );
    expect(res.status).toBe(403);
  });

  it("rejects attempt owned by another student with 403 ATTEMPT_NOT_OWNED", async () => {
    const { token } = mockAuthUser("student");
    const otherStudentId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId: otherStudentId,
      status: "in_progress",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);

    const res = await fetch(
      `${baseUrl}/api/attempts/${new mongoose.Types.ObjectId().toString()}/writing-outline`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          questionId: new mongoose.Types.ObjectId().toString(),
          task: 1,
          task1: { overview: "Overall" },
        }),
      }
    );
    const body = (await res.json()) as { error: { code: string } };
    expect(res.status).toBe(403);
    expect(body.error.code).toBe("ATTEMPT_NOT_OWNED");
  });

  it("rejects submitted attempt with 400 EXAM_ALREADY_SUBMITTED", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("student", studentId);

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      status: "submitted",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);

    const res = await fetch(
      `${baseUrl}/api/attempts/${new mongoose.Types.ObjectId().toString()}/writing-outline`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          questionId: new mongoose.Types.ObjectId().toString(),
          task: 1,
          task1: { overview: "Overall" },
        }),
      }
    );
    const body = (await res.json()) as { error: { code: string } };
    expect(res.status).toBe(400);
    expect(body.error.code).toBe("EXAM_ALREADY_SUBMITTED");
  });

  it("rejects expired attempt past grace period with 403 EXAM_EXPIRED", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("student", studentId);

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      status: "in_progress",
      expiresAt: new Date(Date.now() - (EXAM_GRACE_PERIOD_SECONDS + 30) * 1000),
    } as never);

    const res = await fetch(
      `${baseUrl}/api/attempts/${new mongoose.Types.ObjectId().toString()}/writing-outline`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          questionId: new mongoose.Types.ObjectId().toString(),
          task: 1,
          task1: { overview: "Overall" },
        }),
      }
    );
    const body = (await res.json()) as { error: { code: string } };
    expect(res.status).toBe(403);
    expect(body.error.code).toBe("EXAM_EXPIRED");
  });

  it("rejects mock exams and non-writing practice exams with 400 LESSON_STEP_UNAVAILABLE", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    // Case 1: mock exam
    const { token: t1 } = mockAuthUser("student", studentId);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          kind: "mock",
          sections: [{ skill: "writing" }],
        }),
      }),
    } as never);

    const resMock = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/writing-outline`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${t1}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        questionId: new mongoose.Types.ObjectId().toString(),
        task: 1,
        task1: { overview: "Overall" },
      }),
    });
    const bodyMock = (await resMock.json()) as { error: { code: string } };
    expect(resMock.status).toBe(400);
    expect(bodyMock.error.code).toBe("LESSON_STEP_UNAVAILABLE");

    // Case 2: practice reading-only exam (no writing section)
    const { token: t2 } = mockAuthUser("student", studentId);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "practice",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          kind: "practice",
          sections: [{ skill: "reading" }],
        }),
      }),
    } as never);

    const resReading = await fetch(
      `${baseUrl}/api/attempts/${attemptId.toString()}/writing-outline`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${t2}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          questionId: new mongoose.Types.ObjectId().toString(),
          task: 1,
          task1: { overview: "Overall" },
        }),
      }
    );
    const bodyReading = (await resReading.json()) as { error: { code: string } };
    expect(resReading.status).toBe(400);
    expect(bodyReading.error.code).toBe("LESSON_STEP_UNAVAILABLE");
  });

  it("atomically upserts writingOutlines on practice Writing exam via updatePipeline", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("student", studentId);

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "practice",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          kind: "practice",
          sections: [{ skill: "writing" }],
        }),
      }),
    } as never);
    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        _id: attemptId,
        writingOutlines: [
          {
            questionId: qId,
            task: 2,
            task2: {
              position: "Strongly agree",
              organisation: "parallel",
              paragraphs: [{ point: "Reason 1", explanation: "Exp 1" }],
            },
            updatedAt: new Date(),
          },
        ],
      } as never);

    const res = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/writing-outline`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        questionId: qId.toString(),
        task: 2,
        task2: {
          position: "Strongly agree",
          organisation: "parallel",
          paragraphs: [{ point: "Reason 1", explanation: "Exp 1" }],
        },
      }),
    });
    const body = (await res.json()) as {
      success: boolean;
      data: { outline: { questionId: string; task: number; updatedAt: string } };
    };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.outline.questionId).toBe(qId.toString());
    expect(body.data.outline.task).toBe(2);
    expect(body.data.outline.updatedAt).toBeDefined();

    const [, pipeline, opts] = updateSpy.mock.calls[0] as [
      unknown,
      Array<Record<string, unknown>>,
      Record<string, unknown>,
    ];
    expect(opts.updatePipeline).toBe(true);
    expect(Array.isArray(pipeline)).toBe(true);
    expect(JSON.stringify(pipeline)).not.toContain('"$inc"');
  });
});

describe("getAttemptForGrading integration", () => {
  it("includes serialized writingOutlines and writingTelemetry (defaulting to [])", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const now = new Date("2026-12-03T12:00:00Z");

    vi.spyOn(ClassModel, "findOne").mockReturnValue({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        submittedAt: now,
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Minh" },
        examId: { _id: examId, title: "Practice Writing 1", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: qId,
            groupType: "writing_task_2",
            skill: "writing",
            prompt: "Essay prompt",
            studentAnswer: "My essay...",
            mediaIds: [],
          },
        ],
        writingOutlines: [
          {
            questionId: qId,
            task: 2,
            task2: { position: "Agree", organisation: "single_point" },
            updatedAt: now,
          },
        ],
        writingTelemetry: [
          {
            questionId: qId,
            activeWritingMs: 120_000,
            keystrokes: 450,
            blockedPasteCount: 2,
            suspectedInsertCount: 0,
            structuredModeMs: 30_000,
            firstInputAt: now,
            lastInputAt: now,
          },
        ],
      }),
    } as never);

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.writingOutlines).toEqual([
      {
        questionId: qId.toString(),
        task: 2,
        task2: { position: "Agree", organisation: "single_point" },
        updatedAt: now,
      },
    ]);
    expect(view.writingTelemetry).toEqual([
      {
        questionId: qId.toString(),
        activeWritingMs: 120_000,
        keystrokes: 450,
        blockedPasteCount: 2,
        suspectedInsertCount: 0,
        structuredModeMs: 30_000,
        firstInputAt: now,
        lastInputAt: now,
      },
    ]);
  });

  it("defaults writingOutlines and writingTelemetry to [] for legacy attempts", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const now = new Date("2026-12-03T12:00:00Z");

    vi.spyOn(ClassModel, "findOne").mockReturnValue({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        submittedAt: now,
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Minh" },
        examId: { _id: examId, title: "Legacy Writing", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: qId,
            groupType: "writing_task_1",
            skill: "writing",
            prompt: "Chart prompt",
            studentAnswer: "Legacy essay",
            mediaIds: [],
          },
        ],
      }),
    } as never);

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.writingOutlines).toEqual([]);
    expect(view.writingTelemetry).toEqual([]);
  });
});
