import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { signAccessToken } from "../auth/auth.service.js";
import { startAttempt } from "../attempts/attempt-lifecycle.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import * as examService from "../exams/exam.service.js";
import { getPracticeCatalog, getPracticeTopics } from "../practice/practice.service.js";
import * as assignmentService from "../assignments/assignment.service.js";
import { CreateExamSchema, UpdateExamMetadataSchema, UpdateExamSchema } from "../exams/exam.validation.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { PlacementInvitationModel } from "./placement-invitation.model.js";
import { PlacementResultModel } from "./placement-result.model.js";
import { placementRoutes, teacherPlacementRoutes } from "./placement.routes.js";

let server: Server;
let baseUrl: string;

function makeAuthUser(overrides: Partial<IUser> & { role: IUser["role"] }): {
  user: IUser;
  token: string;
} {
  const id = overrides._id ?? new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: overrides.email ?? `${overrides.role}@test.com`,
    fullName: overrides.fullName ?? `Test ${overrides.role}`,
    role: overrides.role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(overrides.teacherProfile ? { teacherProfile: overrides.teacherProfile } : {}),
  } as unknown as IUser;
  const token = signAccessToken(user, sessionId);
  return { user, token };
}

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/placement", placementRoutes);
  testApp.use("/api/teacher/placement", teacherPlacementRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("Placement invitations, RBAC & Exam purpose extensions", () => {
  it("Exam purpose & discussionEnabled are preserved in create, getById, list (purpose filter), update, clone, and excluded from practice catalog", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    const createSpy = vi.spyOn(ExamModel, "create").mockResolvedValueOnce({
      _id: examId,
      title: "Placement Test L+R+W",
      durationMinutes: 90,
      status: "draft",
      kind: "mock",
      purpose: "placement",
      discussionEnabled: false,
      scoringMode: "band",
      sections: [],
    } as never);

    const created = await examService.create(
      {
        title: "Placement Test L+R+W",
        kind: "mock",
        purpose: "placement",
        discussionEnabled: false,
        durationMinutes: 90,
        sections: [],
      },
      teacherId.toString()
    );

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "placement",
        discussionEnabled: false,
      })
    );
    expect(created.purpose).toBe("placement");
    expect(created.discussionEnabled).toBe(false);

    // list() filters by purpose
    let capturedListQuery: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((q: unknown) => {
      capturedListQuery = q as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockReturnValueOnce({
            skip: vi.fn().mockReturnValueOnce({
              limit: vi.fn().mockResolvedValueOnce([]),
            }),
          }),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await examService.list(teacherId.toString(), "teacher", {
      purpose: "placement",
      page: 1,
      limit: 20,
    });
    expect(capturedListQuery?.purpose).toBe("placement");

    // clone() preserves purpose & discussionEnabled
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      title: "Placement Test L+R+W",
      kind: "mock",
      purpose: "placement",
      discussionEnabled: false,
      scoringMode: "band",
      durationMinutes: 90,
      sections: [],
      createdBy: teacherId,
    } as never);
    const cloneCreateSpy = vi.spyOn(ExamModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      title: "[Bản sao] Placement Test L+R+W",
      status: "draft",
    } as never);

    await examService.clone(examId.toString(), teacherId.toString(), "teacher");
    expect(cloneCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "placement",
        discussionEnabled: false,
      })
    );

    // practice.service.ts excludes purpose === "placement" from catalog
    let capturedPracticeFilter: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((f: unknown) => {
      capturedPracticeFilter = f as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockReturnValueOnce({
            skip: vi.fn().mockReturnValueOnce({
              limit: vi.fn().mockReturnValueOnce({
                lean: vi.fn().mockResolvedValueOnce([]),
              }),
            }),
          }),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getPracticeCatalog(new mongoose.Types.ObjectId().toString(), {});
    expect(capturedPracticeFilter?.purpose).toEqual({ $ne: "placement" });

    let capturedTopicsPipeline: Array<Record<string, unknown>> | undefined;
    vi.spyOn(ExamModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      capturedTopicsPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([]) as never;
    });
    await getPracticeTopics({});
    const matchStage = capturedTopicsPipeline?.[0]?.$match as Record<string, unknown> | undefined;
    expect(matchStage?.purpose).toEqual({ $ne: "placement" });

    // exam.validation rejects kind === "practice" && purpose === "placement"
    expect(
      CreateExamSchema.safeParse({
        body: { title: "Bad", kind: "practice", purpose: "placement", durationMinutes: 30 },
      }).success
    ).toBe(false);
    expect(
      UpdateExamSchema.safeParse({
        params: { id: examId.toString() },
        body: { kind: "practice", purpose: "placement" },
      }).success
    ).toBe(false);
    expect(
      UpdateExamMetadataSchema.safeParse({
        params: { id: examId.toString() },
        body: { kind: "practice", purpose: "placement" },
      }).success
    ).toBe(false);
  });

  it("rejects assigning a placement exam via regular assignments (create & bulkCreate)", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId().toString();
    const classId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
      purpose: "placement",
    } as never);
    await expect(
      assignmentService.create(
        {
          examId,
          classId,
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        teacherId,
        "teacher"
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "VALIDATION_ERROR",
    });

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
      purpose: "placement",
    } as never);
    await expect(
      assignmentService.bulkCreate(
        {
          examId,
          classIds: [classId],
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        teacherId,
        "teacher"
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "VALIDATION_ERROR",
    });
  });

  it("blocks grader teacher from POST /api/teacher/placement/invitations with 403 TEACHER_MODE_FORBIDDEN", async () => {
    const { user: grader, token } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "grader",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(grader),
    } as never);

    const res = await fetch(`${baseUrl}/api/teacher/placement/invitations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        studentIds: [new mongoose.Types.ObjectId().toString()],
        examId: new mongoose.Types.ObjectId().toString(),
      }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TEACHER_MODE_FORBIDDEN");
  });

  it("rejects creating invitations when exam.purpose !== 'placement'", async () => {
    const { user: teacher, token } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          purpose: "standard",
          status: "published",
        }),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/teacher/placement/invitations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        studentIds: [new mongoose.Types.ObjectId().toString()],
        examId: new mongoose.Types.ObjectId().toString(),
      }),
    });

    expect(res.status).toBe(400);
  });

  it("creates invitations, skips students with existing active invitations, and auto-adds students to targetClassId", async () => {
    const { user: teacher, token } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const examId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          purpose: "placement",
          status: "published",
        }),
      }),
    } as never);
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: classId,
          teacherId: teacher._id,
          students: [],
        }),
      }),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: s1 }, { _id: s2 }]),
      }),
    } as never);
    const createInvSpy = vi
      .spyOn(PlacementInvitationModel, "bulkWrite")
      .mockResolvedValueOnce({ upsertedIds: { 0: new mongoose.Types.ObjectId() } } as never);
    const classUpdateSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const res = await fetch(`${baseUrl}/api/teacher/placement/invitations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        studentIds: [s1.toString(), s2.toString()],
        examId: examId.toString(),
        targetClassId: classId.toString(),
        showScoreAfterSubmit: false,
        note: "Khảo sát đầu vào K12",
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      success: boolean;
      data: { created: number; skipped: number };
    };
    expect(body.data).toEqual({ created: 1, skipped: 1 });
    expect(createInvSpy).toHaveBeenCalledTimes(1);
    expect(createInvSpy).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({
        updateOne: expect.objectContaining({
          update: { $setOnInsert: expect.objectContaining({
            studentId: s1, examId, targetClassId: classId, assignedBy: teacher._id,
            status: "assigned", showScoreAfterSubmit: false, note: "Khảo sát đầu vào K12",
          }) },
        }),
      })]),
      { ordered: false }
    );
    expect(classUpdateSpy).toHaveBeenCalledWith(
      { _id: classId },
      { $addToSet: { students: { $each: [s1] } } }
    );
  });

  it("enforces invitation gate in startAttempt: uninvited student gets 403 FORBIDDEN even if REQUIRE_ASSIGNMENT_FOR_ATTEMPT is true, while invited student bypasses assignment check", async () => {
    const originalReqAssign = env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT;
    env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = true;
    try {
      const studentId = new mongoose.Types.ObjectId();
      const examId = new mongoose.Types.ObjectId();
      const qId = new mongoose.Types.ObjectId();

      // 1. Uninvited student -> 403 FORBIDDEN
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
        _id: examId,
        status: "published",
        kind: "mock",
        purpose: "placement",
        durationMinutes: 60,
      } as never);
      vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValueOnce(null as never);

      await expect(
        startAttempt(studentId.toString(), examId.toString())
      ).rejects.toMatchObject({
        statusCode: 403,
        errorCode: "FORBIDDEN",
      });

      // 2. Invited student -> succeeds and snapshots examPurpose: "placement" & updates invitation to in_progress
      const invId = new mongoose.Types.ObjectId();
      const attemptId = new mongoose.Types.ObjectId();
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
        _id: examId,
        status: "published",
        kind: "mock",
        purpose: "placement",
        scoringMode: "band",
        durationMinutes: 60,
      } as never);
      vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValueOnce({
        _id: invId,
        studentId,
        examId,
        status: "assigned",
        intakeCompletedAt: new Date(),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          _id: examId,
          title: "Placement Exam",
          kind: "mock",
          purpose: "placement",
          scoringMode: "band",
          durationMinutes: 60,
          contentRevision: 0,
          sections: [
            {
              _id: new mongoose.Types.ObjectId(),
              skill: "listening",
              part: 1,
              title: "Part 1",
              questionGroups: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  groupType: "form_completion",
                  instructions: "Fill",
                  config: {},
                  questions: [
                    {
                      _id: qId,
                      questionNumber: 1,
                      prompt: "Q1",
                      acceptedAnswers: ["cat"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      } as never);
      vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
      const createAttemptSpy = vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
        _id: attemptId,
        examId,
        studentId,
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
        status: "in_progress",
        examKind: "mock",
        examPurpose: "placement",
      } as never);
      const updateInvSpy = vi
        .spyOn(PlacementInvitationModel, "updateOne")
        .mockResolvedValueOnce({ modifiedCount: 1 } as never);

      const started = await startAttempt(studentId.toString(), examId.toString());
      expect(started.attemptId).toBe(attemptId.toString());
      expect(createAttemptSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          examPurpose: "placement",
        })
      );
      expect(updateInvSpy).toHaveBeenCalledWith(
        { _id: invId, status: { $in: ["assigned", "in_progress"] } },
        { $set: { status: "in_progress", attemptId } }
      );
    } finally {
      env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = originalReqAssign;
    }
  });

  it("revoking an invitation sets status=revoked and blocks POST /api/placement/start with 403; reopening resets to assigned", async () => {
    const teacher = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const student = makeAuthUser({ role: "student" });
    const invId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    // Revoke
    const invDoc = {
      _id: invId,
      studentId: student.user._id,
      examId,
      assignedBy: teacher.user._id,
      status: "assigned",
      showScoreAfterSubmit: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher.user),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findById").mockResolvedValueOnce(invDoc as never);
    vi.spyOn(PlacementInvitationModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
    vi.spyOn(AttemptModel, "updateMany").mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const revokeRes = await fetch(
      `${baseUrl}/api/teacher/placement/invitations/${invId.toString()}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${teacher.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "revoke" }),
      }
    );
    expect(revokeRes.status).toBe(200);
    expect(invDoc.status).toBe("revoked");

    // Student attempts POST /api/placement/start after revoke -> 403
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student.user),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(PlacementInvitationModel, "exists").mockResolvedValueOnce(null as never);

    const startRes = await fetch(`${baseUrl}/api/placement/start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fullName: "Nguyen Van A",
        classLevelLabel: "11A1",
        phone: "0901111111",
        parentPhone: "0902222222",
        targetBand: 6.5,
        examDate: "2027-06-15",
      }),
    });
    expect(startRes.status).toBe(403);

    // Reopen
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher.user),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findById").mockResolvedValueOnce(invDoc as never);
    vi.spyOn(PlacementInvitationModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "updateMany").mockResolvedValueOnce({ modifiedCount: 0 } as never);

    const reopenRes = await fetch(
      `${baseUrl}/api/teacher/placement/invitations/${invId.toString()}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${teacher.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "reopen" }),
      }
    );
    expect(reopenRes.status).toBe(200);
    expect(invDoc.status).toBe("assigned");
  });

  it("GET /api/placement/current hides latestResult if visibleToStudent=false, and GET /api/placement/results/:attemptId returns 403 SCORE_HIDDEN", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce(null),
        }),
      }),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          fullName: "Student A",
          classLevelLabel: "11A1",
          phone: "0901",
          parentPhone: "0902",
          targetBand: 6.5,
          examDate: new Date("2027-06-15T00:00:00Z"),
        }),
      }),
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          userId: student._id,
          attemptId,
          examId,
          visibleToStudent: false,
          groupTypeStats: [],
          weakGroupTypes: [],
          estimatedBands: { listening: { band: 6.0, isEstimate: true } },
        }),
      }),
    } as never);

    const currentRes = await fetch(`${baseUrl}/api/placement/current`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(currentRes.status).toBe(200);
    const currentBody = (await currentRes.json()) as {
      data: { invitation: unknown; latestResult: unknown };
    };
    expect(currentBody.data.invitation).toBeNull();
    expect(currentBody.data.latestResult).toBeNull();

    // GET /api/placement/results/:attemptId -> 403 SCORE_HIDDEN
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        userId: student._id,
        attemptId,
        examId,
        visibleToStudent: false,
        groupTypeStats: [],
        weakGroupTypes: [],
        estimatedBands: {},
      }),
    } as never);

    const resultRes = await fetch(
      `${baseUrl}/api/placement/results/${attemptId.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(resultRes.status).toBe(403);
    const resultBody = (await resultRes.json()) as { error: { code: string } };
    expect(resultBody.error.code).toBe("SCORE_HIDDEN");
  });

  it("GET /api/teacher/placement/invitations returns invited students with synced entrance milestone scores", async () => {
    const { user: teacher, token } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const invId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher),
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "find").mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          populate: vi.fn().mockReturnValueOnce({
            populate: vi.fn().mockReturnValueOnce({
              sort: vi.fn().mockReturnValueOnce({
                skip: vi.fn().mockReturnValueOnce({
                  limit: vi.fn().mockReturnValueOnce({
                    lean: vi.fn().mockResolvedValueOnce([
                      {
                        _id: invId,
                        status: "completed",
                        showScoreAfterSubmit: true,
                        attemptId,
                        createdAt: new Date(),
                        updatedAt: new Date(),
                        studentId: {
                          _id: studentId,
                          fullName: "Nguyen Van A",
                          email: "a@test.com",
                          classLevelLabel: "11A1",
                          parentPhone: "0902",
                          targetBand: 7.0,
                          milestoneTests: [
                            {
                              milestoneKey: "entrance",
                              listening: 6.5,
                              reading: 7.0,
                              writing: 6.0,
                              speaking: null,
                            },
                          ],
                        },
                        examId: {
                          _id: examId,
                          title: "Placement Exam 1",
                          durationMinutes: 90,
                        },
                        targetClassId: null,
                        assignedBy: { _id: teacher._id, fullName: teacher.fullName },
                      },
                    ]),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(PlacementResultModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([
        {
          _id: new mongoose.Types.ObjectId(),
          userId: studentId,
          attemptId,
          examId,
          groupTypeStats: [],
          weakGroupTypes: ["matching_headings"],
          estimatedBands: {
            listening: { band: 6.5, isEstimate: true },
            reading: { band: 7.0, isEstimate: true },
            writing: 6.0,
          },
          visibleToStudent: true,
          createdAt: new Date(),
        },
      ]),
    } as never);

    const res = await fetch(`${baseUrl}/api/teacher/placement/invitations`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        items: Array<{
          student: {
            entranceScores: {
              listening: number | null;
              reading: number | null;
              writing: number | null;
            };
          };
        }>;
      };
    };
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].student.entranceScores).toMatchObject({
      listening: 6.5,
      reading: 7.0,
      writing: 6.0,
    });
  });
});
