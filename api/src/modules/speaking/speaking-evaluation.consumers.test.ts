import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { getClassIntelligence } from "../analytics/class-intelligence.js";
import { getStudentIntelligence } from "../analytics/student-intelligence.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ClassModel } from "../classes/class.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { getIndividualWeeklyReport } from "../practice/weekly-report.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { SpeakingEvaluationModel } from "./speaking-evaluation.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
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

describe("SpeakingEvaluationModel 4 consumers isolation & hidden assignment guard", () => {
  it("Consumer 1: GET /api/speaking-evaluations/me excludes hidden attempt evaluations and excludes countsTowardBand=false from rollingSpeakingBand", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const sessionId = "sess-student";
    const user = {
      _id: studentId,
      email: "student@test.com",
      role: "student",
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(user),
    } as never);
    const token = signAccessToken(user, sessionId);

    const hiddenAttemptId = new mongoose.Types.ObjectId();
    const hiddenAssignId = new mongoose.Types.ObjectId();
    const visibleEvalId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: hiddenAttemptId, assignmentId: hiddenAssignId },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: hiddenAssignId }]),
      }),
    } as never);

    const capturedFilters: Array<Record<string, unknown>> = [];
    vi.spyOn(SpeakingEvaluationModel, "find").mockImplementation((f: unknown) => {
      capturedFilters.push(f as Record<string, unknown>);
      if (capturedFilters.length === 1) {
        return {
          sort: vi.fn().mockReturnValueOnce({
            skip: vi.fn().mockReturnValueOnce({
              limit: vi.fn().mockReturnValueOnce({
                lean: vi.fn().mockResolvedValueOnce([
                  {
                    _id: visibleEvalId,
                    studentId,
                    teacherId: new mongoose.Types.ObjectId(),
                    evaluatedAt: new Date(),
                    overallBand: 6.5,
                    source: "class_session",
                    countsTowardBand: true,
                  },
                ]),
              }),
            }),
          }),
        } as never;
      }
      return {
        select: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValueOnce([{ overallBand: 6.5 }]),
            }),
          }),
        }),
      } as never;
    });
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        items: Array<{ id: string }>;
        rollingSpeakingBand: number | null;
      };
    };

    expect(body.data.items).toHaveLength(1);
    expect(body.data.rollingSpeakingBand).toBe(6.5);
    // List filter must exclude hiddenAttemptId
    expect(JSON.stringify(capturedFilters[0])).toContain(hiddenAttemptId.toString());
    expect(JSON.stringify(capturedFilters[0])).toContain("$nin");
    // Rolling band filter must ALSO exclude countsTowardBand: false
    expect(capturedFilters[1].countsTowardBand).toEqual({ $ne: false });
  });

  it("Consumer 2: student-intelligence excludes countsTowardBand=false and hidden assignment attempt evaluations", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const hiddenAssignId = new mongoose.Types.ObjectId();
    const hiddenAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      {
        listening: [],
        reading: [],
        writing: [],
        overall: [],
        baseline: [],
        counts: [],
        summary: [],
        practiceDays: [],
        mastery: [],
        skillAccuracy: [],
        pacing: [],
      },
    ] as never);
    vi.spyOn(WritingReviewModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: hiddenAttemptId }]),
      }),
    } as never);

    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(SpeakingEvaluationModel, "find").mockImplementationOnce((f: unknown) => {
      capturedFilter = f as Record<string, unknown>;
      return {
        sort: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([
              {
                _id: new mongoose.Types.ObjectId(),
                studentId,
                teacherId: new mongoose.Types.ObjectId(),
                evaluatedAt: new Date(),
                overallBand: 6.0,
                countsTowardBand: true,
              },
            ]),
          }),
        }),
      } as never;
    });
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const intel = await getStudentIntelligence(
      studentId.toString(),
      [hiddenAssignId.toString()],
      null
    );

    expect(intel.rollingMockBand.speaking).toBe(6.0);
    expect(capturedFilter?.countsTowardBand).toEqual({ $ne: false });
    expect(JSON.stringify(capturedFilter)).toContain(hiddenAttemptId.toString());
    expect(JSON.stringify(capturedFilter)).toContain("$nin");
  });

  it("Consumer 3: class-intelligence filters SpeakingEvaluationModel with countsTowardBand: { $ne: false }", async () => {
    const classId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);

    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(SpeakingEvaluationModel, "find").mockImplementationOnce((f: unknown) => {
      capturedFilter = f as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      } as never;
    });

    await getClassIntelligence(classId, [], [], null, "30d");
    expect(capturedFilter?.countsTowardBand).toEqual({ $ne: false });
  });

  it("Consumer 4: weekly-report filters SpeakingEvaluationModel with countsTowardBand: { $ne: false }", async () => {
    const classId = new mongoose.Types.ObjectId();
    const teacherId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: classId,
            name: "C1",
            code: "C1",
            teacherId,
            students: [{ _id: s1, fullName: "S1", email: "s1@test.com" }],
          }),
        }),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValueOnce([]) }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValueOnce([]) }),
      }),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValueOnce(null) }),
    } as never);
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({ _id: classId, teacherId: { fullName: "T" } }),
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValueOnce([]) }),
        }),
      }),
    } as never);

    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(SpeakingEvaluationModel, "findOne").mockImplementationOnce((f: unknown) => {
      capturedFilter = f as Record<string, unknown>;
      return {
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce(null),
        }),
      } as never;
    });

    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      {
        listening: [],
        reading: [],
        writing: [],
        overall: [],
        baseline: [],
        counts: [],
        summary: [],
        practiceDays: [],
        mastery: [],
        skillAccuracy: [],
        pacing: [],
      },
    ] as never);
    vi.spyOn(WritingReviewModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(SpeakingEvaluationModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        limit: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValueOnce([]) }),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getIndividualWeeklyReport(
      { id: teacherId.toString(), role: "teacher" },
      classId.toString(),
      s1.toString(),
      "2026-10-19"
    );

    expect(capturedFilter?.countsTowardBand).toEqual({ $ne: false });
  });
});
