import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { normalizeEssayText } from "../../common/utils/essay-text.util.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { WritingRevisionModel } from "./writing-revision.model.js";
import {
  assertRevisionInvariants,
  createInitialSuggestDoc,
  extractDocSuggestionIds,
  stripInserted,
} from "./writing-revision.util.js";
import {
  getWritingRevisions,
  importAiSuggestions,
  resolveWritingSuggestion,
  updateWritingRevision,
} from "./writing-revision.service.js";

function mockAttemptPopulate(attemptDoc: unknown) {
  vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
    populate: vi.fn().mockResolvedValue(attemptDoc),
  } as never);
}

function mockNoActiveClaim() {
  vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
    lean: vi.fn().mockResolvedValue(null),
  } as never);
}

function mockActiveClaim(teacherId: mongoose.Types.ObjectId, teacherName = "Cô Lan") {
  vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
    lean: vi.fn().mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      attemptId: new mongoose.Types.ObjectId(),
      kind: "writing",
      teacherId,
      teacherName,
      claimedAt: new Date(),
      expiresAt: new Date(Date.now() + 120_000),
    }),
  } as never);
}

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("writing-revision.service", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const otherTeacherId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();

  function makeWritingAttempt(overrides: Record<string, unknown> = {}) {
    return {
      _id: attemptId,
      studentId,
      status: "submitted",
      examId: {
        _id: examId,
        title: "Writing Test",
        createdBy: teacherId,
      },
      assignmentId: null,
      skills: ["writing"],
      answers: [],
      resultDetails: [
        {
          questionId: q1Id,
          groupType: "writing_task_1",
          skill: "writing",
          studentAnswer:
            "  \r\n First paragraph line 1.\rLine 2.\n   \t  \n\n\nSecond paragraph.  ",
          prompt: "Describe the chart.",
        },
        {
          questionId: q2Id,
          groupType: "writing_task_2",
          skill: "writing",
          studentAnswer: "He go to school every day.",
          prompt: "Discuss both views.",
        },
      ],
      ...overrides,
    };
  }

  describe("getWritingRevisions", () => {
    it("auto-builds baseline docs with normalized baseText and version=0 for teacher when no revisions exist", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      vi.spyOn(WritingRevisionModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([]),
        }),
      } as never);

      const res = await getWritingRevisions(attemptId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
        teacherMode: "full",
      });

      const expectedBase1 = normalizeEssayText(
        "  \r\n First paragraph line 1.\rLine 2.\n   \t  \n\n\nSecond paragraph.  "
      );
      expect(res.task1).toBeTruthy();
      expect(res.task1?.version).toBe(0);
      expect(res.task1?.baseText).toBe(expectedBase1);
      expect(stripInserted(res.task1?.docJson)).toBe(expectedBase1);
      expect(res.task2?.version).toBe(0);
      expect(res.task2?.baseText).toBe("He go to school every day.");
    });

    it("denies teacher/grader without grading permission (403 FORBIDDEN)", async () => {
      const graderId = new mongoose.Types.ObjectId();
      mockAttemptPopulate(makeWritingAttempt());
      vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
        mode: "grader",
        studentIds: [],
        classIds: [],
        canGradeWriting: true,
        canGradeSpeaking: false,
        canGradePaidRequests: false,
      });

      await expect(
        getWritingRevisions(attemptId.toString(), {
          id: graderId.toString(),
          role: "teacher",
          teacherMode: "grader",
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it("enforces assertScoreVisible (403 SCORE_HIDDEN) for students", async () => {
      mockAttemptPopulate(
        makeWritingAttempt({
          assignmentId: {
            _id: new mongoose.Types.ObjectId(),
            showScoreAfterSubmit: false,
          },
        })
      );

      await expect(
        getWritingRevisions(attemptId.toString(), {
          id: studentId.toString(),
          role: "student",
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        errorCode: "SCORE_HIDDEN",
      });
    });

    it("filters student view to publishedToStudent=true and strips pending AI suggestions & marks cleanly", async () => {
      const baseText = "She go to school.";
      const docWithMixedSuggestions = {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "She " },
              {
                type: "text",
                text: "go",
                marks: [{ type: "suggestionDelete", attrs: { sid: "ai-pending" } }],
              },
              {
                type: "text",
                text: "goes",
                marks: [{ type: "suggestionInsert", attrs: { sid: "ai-pending" } }],
              },
              { type: "text", text: " to " },
              {
                type: "text",
                text: "school",
                marks: [{ type: "suggestionDelete", attrs: { sid: "t-1" } }],
              },
              {
                type: "text",
                text: "university",
                marks: [{ type: "suggestionInsert", attrs: { sid: "t-1" } }],
              },
              { type: "text", text: "." },
            ],
          },
        ],
      };

      mockAttemptPopulate(makeWritingAttempt());
      vi.spyOn(WritingRevisionModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            {
              _id: new mongoose.Types.ObjectId(),
              attemptId,
              questionId: q1Id,
              task: 1,
              studentId,
              baseText: "Draft 1",
              baseHash: "h1",
              docJson: createInitialSuggestDoc("Draft 1"),
              suggestions: [],
              version: 1,
              publishedToStudent: false,
            },
            {
              _id: new mongoose.Types.ObjectId(),
              attemptId,
              questionId: q2Id,
              task: 2,
              studentId,
              baseText,
              baseHash: "h2",
              docJson: docWithMixedSuggestions,
              suggestions: [
                {
                  sid: "ai-pending",
                  kind: "replace",
                  authorId: teacherId,
                  authorRole: "ai",
                  authorName: "AI",
                  status: "pending",
                  createdAt: new Date(),
                },
                {
                  sid: "t-1",
                  kind: "replace",
                  authorId: teacherId,
                  authorRole: "teacher",
                  authorName: "Cô Lan",
                  status: "pending",
                  createdAt: new Date(),
                },
                {
                  sid: "ai-accepted",
                  kind: "insert",
                  authorId: teacherId,
                  authorRole: "ai",
                  authorName: "AI",
                  status: "accepted",
                  createdAt: new Date(),
                },
              ],
              version: 2,
              publishedToStudent: true,
            },
          ]),
        }),
      } as never);

      const res = await getWritingRevisions(attemptId.toString(), {
        id: studentId.toString(),
        role: "student",
      });

      expect(res.task1).toBeNull();
      expect(res.task2).not.toBeNull();
      expect(res.task2?.suggestions.map((s) => s.sid)).toEqual(["t-1", "ai-accepted"]);
      expect(extractDocSuggestionIds(res.task2?.docJson)).toEqual(["t-1"]);
      expect(normalizeEssayText(stripInserted(res.task2?.docJson))).toBe(baseText);
    });
  });

  describe("updateWritingRevision", () => {
    it("creates version 1 on baseVersion=0 even when raw essay had CRLF, 3 blank lines, and leading spaces", async () => {
      const messyEssay = "   \r\n  Para one.\r\n\r\n\r\n   \t \nPara two.  ";
      const baseText = normalizeEssayText(messyEssay);
      const docJson = createInitialSuggestDoc(baseText);

      mockAttemptPopulate(
        makeWritingAttempt({
          resultDetails: [
            {
              questionId: q1Id,
              groupType: "writing_task_1",
              skill: "writing",
              studentAnswer: messyEssay,
              prompt: "Prompt",
            },
          ],
        })
      );
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(WritingRevisionModel, "create").mockImplementationOnce(((payload: Record<string, unknown>) =>
        Promise.resolve({
          _id: new mongoose.Types.ObjectId(),
          ...payload,
          toObject: () => ({ _id: new mongoose.Types.ObjectId(), ...payload }),
        })) as never);

      const saved = await updateWritingRevision(
        attemptId.toString(),
        1,
        {
          docJson,
          suggestions: [],
          baseVersion: 0,
        },
        { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
      );

      expect(saved.version).toBe(1);
      expect(saved.baseText).toBe(baseText);
    });

    it("rejects with 409 CONFLICT when active GradingClaim is held by a different teacher", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockActiveClaim(otherTeacherId, "Thầy Minh");

      await expect(
        updateWritingRevision(
          attemptId.toString(),
          2,
          {
            docJson: createInitialSuggestDoc("He go to school every day."),
            suggestions: [],
            baseVersion: 0,
          },
          { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
        )
      ).rejects.toThrow(ConflictError);
    });

    it("rejects with 409 REVISION_CONFLICT when baseVersion mismatches persisted version", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOneAndUpdate").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);

      await expect(
        updateWritingRevision(
          attemptId.toString(),
          2,
          {
            docJson: createInitialSuggestDoc("He go to school every day."),
            suggestions: [],
            baseVersion: 3,
          },
          { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        errorCode: "REVISION_CONFLICT",
      });
    });

    it("rejects with 400 VALIDATION_ERROR when stripInserted(docJson) violates baseText invariant", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();

      await expect(
        updateWritingRevision(
          attemptId.toString(),
          2,
          {
            docJson: createInitialSuggestDoc("Tampered original essay."),
            suggestions: [],
            baseVersion: 1,
          },
          { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: "VALIDATION_ERROR",
      });
    });
  });

  describe("resolveWritingSuggestion", () => {
    const baseText = "He go home.";
    const revDoc = {
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      questionId: q2Id,
      task: 2 as const,
      studentId,
      baseText,
      baseHash: "hash",
      docJson: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "He " },
              {
                type: "text",
                text: "go",
                marks: [{ type: "suggestionDelete", attrs: { sid: "s1" } }],
              },
              {
                type: "text",
                text: "goes",
                marks: [{ type: "suggestionInsert", attrs: { sid: "s1" } }],
              },
              { type: "text", text: " home." },
              {
                type: "text",
                text: " Indeed.",
                marks: [{ type: "suggestionInsert", attrs: { sid: "ai-1" } }],
              },
            ],
          },
        ],
      },
      suggestions: [
        {
          sid: "s1",
          kind: "replace" as const,
          authorId: teacherId,
          authorRole: "teacher" as const,
          authorName: "Cô Lan",
          status: "pending" as const,
          createdAt: new Date("2026-12-01T00:00:00Z"),
        },
        {
          sid: "ai-1",
          kind: "insert" as const,
          authorId: teacherId,
          authorRole: "ai" as const,
          authorName: "AI",
          status: "pending" as const,
          createdAt: new Date("2026-12-01T00:00:00Z"),
        },
      ],
      version: 2,
      publishedToStudent: true,
    };

    it("lets teacher accept and reopen while preserving stripInserted invariant and incrementing version", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(revDoc),
      } as never);
      vi.spyOn(WritingRevisionModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, u: unknown) => {
        const set = (u as { $set: { suggestions: typeof revDoc.suggestions } }).$set;
        return {
          lean: vi.fn().mockResolvedValue({
            ...revDoc,
            suggestions: set.suggestions,
            version: 3,
          }),
        };
      }) as never);

      const accepted = await resolveWritingSuggestion(
        attemptId.toString(),
        2,
        { sid: "s1", action: "accept" },
        { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
      );

      expect(accepted.version).toBe(3);
      expect(accepted.suggestion.status).toBe("accepted");
      expect(() =>
        assertRevisionInvariants({
          docJson: revDoc.docJson,
          baseText,
          suggestions: accepted.suggestions,
        })
      ).not.toThrow();

      // Now reopen
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          ...revDoc,
          suggestions: accepted.suggestions,
          version: 3,
        }),
      } as never);
      vi.spyOn(WritingRevisionModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, u: unknown) => {
        const set = (u as { $set: { suggestions: typeof revDoc.suggestions } }).$set;
        return {
          lean: vi.fn().mockResolvedValue({
            ...revDoc,
            suggestions: set.suggestions,
            version: 4,
          }),
        };
      }) as never);

      const reopened = await resolveWritingSuggestion(
        attemptId.toString(),
        2,
        { sid: "s1", action: "reopen" },
        { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
      );
      expect(reopened.version).toBe(4);
      expect(reopened.suggestion.status).toBe("pending");
    });

    it("forbids student from reopening (403 FORBIDDEN) or resolving pending AI suggestion (403 FORBIDDEN)", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      await expect(
        resolveWritingSuggestion(
          attemptId.toString(),
          2,
          { sid: "s1", action: "reopen" },
          { id: studentId.toString(), role: "student" }
        )
      ).rejects.toThrow(ForbiddenError);

      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(revDoc),
      } as never);
      await expect(
        resolveWritingSuggestion(
          attemptId.toString(),
          2,
          { sid: "ai-1", action: "accept" },
          { id: studentId.toString(), role: "student" }
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("rejects student resolve with 409 CONFLICT when a teacher holds an active GradingClaim", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockActiveClaim(teacherId, "Cô Lan");

      await expect(
        resolveWritingSuggestion(
          attemptId.toString(),
          2,
          { sid: "s1", action: "reject" },
          { id: studentId.toString(), role: "student" }
        )
      ).rejects.toThrow(ConflictError);
    });

    it("allows student to reject a published pending teacher suggestion when no claim is active", async () => {
      const cleanDoc = {
        ...revDoc,
        docJson: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "He " },
                {
                  type: "text",
                  text: "go",
                  marks: [{ type: "suggestionDelete", attrs: { sid: "s1" } }],
                },
                {
                  type: "text",
                  text: "goes",
                  marks: [{ type: "suggestionInsert", attrs: { sid: "s1" } }],
                },
                { type: "text", text: " home." },
              ],
            },
          ],
        },
        suggestions: [revDoc.suggestions[0]],
      };
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(cleanDoc),
      } as never);
      vi.spyOn(WritingRevisionModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, u: unknown) => {
        const set = (u as { $set: { suggestions: typeof cleanDoc.suggestions } }).$set;
        return {
          lean: vi.fn().mockResolvedValue({
            ...cleanDoc,
            suggestions: set.suggestions,
            version: 3,
          }),
        };
      }) as never);

      const res = await resolveWritingSuggestion(
        attemptId.toString(),
        2,
        { sid: "s1", action: "reject" },
        { id: studentId.toString(), role: "student" }
      );
      expect(res.suggestion.status).toBe("rejected");
      expect(res.suggestion.resolvedRole).toBe("student");
      expect(res.version).toBe(3);
    });
  });

  describe("importAiSuggestions", () => {
    it("throws 404 when AiWritingFeedback does not exist or is not succeeded", async () => {
      mockAttemptPopulate(makeWritingAttempt());
      mockNoActiveClaim();
      vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);

      await expect(
        importAiSuggestions(
          attemptId.toString(),
          2,
          {},
          { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
        )
      ).rejects.toThrow(NotFoundError);
    });

    it("imports located AI errors as authorRole='ai' status='pending' suggestions, skipping unlocated/overlapping spans", async () => {
      const baseText = "He go to school every day.";
      mockAttemptPopulate(
        makeWritingAttempt({
          resultDetails: [
            {
              questionId: q2Id,
              groupType: "writing_task_2",
              skill: "writing",
              studentAnswer: baseText,
              prompt: "Prompt",
            },
          ],
        })
      );
      mockNoActiveClaim();
      vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          attemptId,
          status: "succeeded",
          tasks: [
            {
              task: 2,
              questionId: q2Id,
              errors: [
                {
                  quote: "go",
                  category: "grammar",
                  severity: "major",
                  explanationVi: "Chia động từ số ít.",
                  correction: "goes",
                  start: 3,
                  end: 5,
                },
                {
                  quote: "go",
                  category: "grammar",
                  severity: "minor",
                  explanationVi: "Trùng vị trí.",
                  correction: "went",
                  start: 3,
                  end: 5,
                },
                {
                  quote: "missing phrase",
                  category: "vocabulary",
                  severity: "minor",
                  explanationVi: "Không định vị được.",
                  correction: "better phrase",
                  start: null,
                  end: null,
                  unlocated: true,
                },
              ],
            },
          ],
        }),
      } as never);
      vi.spyOn(WritingRevisionModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(WritingRevisionModel, "create").mockImplementationOnce(((payload: Record<string, unknown>) =>
        Promise.resolve({
          _id: new mongoose.Types.ObjectId(),
          ...payload,
          toObject: () => ({ _id: new mongoose.Types.ObjectId(), ...payload }),
        })) as never);

      const res = await importAiSuggestions(
        attemptId.toString(),
        2,
        {},
        { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
      );

      expect(res.added).toBe(1);
      expect(res.version).toBe(1);
      expect(res.suggestions).toHaveLength(1);
      expect(res.suggestions[0]).toMatchObject({
        kind: "replace",
        authorRole: "ai",
        status: "pending",
        aiErrorCategory: "grammar",
        comment: "Chia động từ số ít.",
      });
      expect(() =>
        assertRevisionInvariants({
          docJson: res.docJson,
          baseText,
          suggestions: res.suggestions,
        })
      ).not.toThrow();
    });
  });
});

describe("writing-revision HTTP routes", () => {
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

  function mockAuthUser(role: "student" | "teacher" | "admin") {
    const id = new mongoose.Types.ObjectId();
    const sessionId = `sess-${id.toString()}`;
    const user = {
      _id: id,
      email: `${role}@example.com`,
      role,
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockImplementation((() => {
      const query = {
        select: vi.fn().mockImplementation(() => {
          const res = Promise.resolve(user) as Promise<IUser> & {
            lean: () => Promise<IUser>;
          };
          res.lean = vi.fn().mockResolvedValue(user);
          return res;
        }),
      };
      return query as never;
    }) as never);

    return { user, token: signAccessToken(user, sessionId) };
  }

  it("mounts /api/writing-revisions and enforces RBAC on PUT", async () => {
    const { token: studentToken } = mockAuthUser("student");
    const attemptId = new mongoose.Types.ObjectId().toString();

    const putRes = await fetch(`${baseUrl}/api/writing-revisions/${attemptId}/1`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${studentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        docJson: createInitialSuggestDoc("Hello"),
        suggestions: [],
        baseVersion: 0,
      }),
    });

    expect(putRes.status).toBe(403);
  });
});
