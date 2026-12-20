import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { invalidateGraderScopeCache } from "../../common/utils/grader-scope.util.js";
import { env } from "../../config/env.js";
import * as minioConfig from "../../config/minio.js";
import { signAccessToken } from "../auth/auth.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { evaluateQuestionGroupsPerItem } from "../attempts/attempt-grading.js";
import { getAttemptResult } from "../attempts/attempt-reporting.service.js";
import { TeacherGradingRequestModel } from "../billing/teacher-grading-request.model.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel, type IExam, type IQuestionGroup } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { MediaModel } from "../media/media.model.js";
import { deleteMedia } from "../media/media.service.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel, type IUser, type TeacherMode } from "../users/user.model.js";
import { UserVocabularyModel } from "../vocabulary/user-vocabulary.model.js";
import { LessonProgressModel } from "./lesson-progress.model.js";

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

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: {
    id?: mongoose.Types.ObjectId;
    accountTier?: "free" | "premium";
    proExpiresAt?: Date | null;
    proTrialEndsAt?: Date | null;
    teacherMode?: TeacherMode;
    teacherProfile?: Record<string, unknown>;
  } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    ...(opts.proExpiresAt !== undefined ? { proExpiresAt: opts.proExpiresAt } : {}),
    ...(opts.proTrialEndsAt !== undefined ? { proTrialEndsAt: opts.proTrialEndsAt } : {}),
    teacherMode: opts.teacherMode,
    ...(opts.teacherProfile ? { teacherProfile: opts.teacherProfile } : {}),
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

  return { id, user, token: signAccessToken(user, sessionId) };
}

function makeRichDoc(mediaId: string, text = "Hello") {
  return {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text }] },
      { type: "image", attrs: { mediaId, alt: "img" } },
    ],
  };
}

function makePracticeListeningExam(overrides: Record<string, unknown> = {}) {
  const examId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const sectionId = new mongoose.Types.ObjectId();
  const audioMediaId = new mongoose.Types.ObjectId();
  const introImgId = new mongoose.Types.ObjectId();
  const card1Id = new mongoose.Types.ObjectId();
  const card2Id = new mongoose.Types.ObjectId();
  const cardAudioId = new mongoose.Types.ObjectId();
  const cardImgId = new mongoose.Types.ObjectId();
  const warmupQ1Id = new mongoose.Types.ObjectId();
  const warmupQ2Id = new mongoose.Types.ObjectId();
  const warmupQ3Id = new mongoose.Types.ObjectId();
  const seg1Id = new mongoose.Types.ObjectId();
  const imgMatchId = new mongoose.Types.ObjectId();
  const imgMatchMediaId = new mongoose.Types.ObjectId();
  const miniQ1Id = new mongoose.Types.ObjectId();
  const exQ1Id = new mongoose.Types.ObjectId();
  const solDocId = new mongoose.Types.ObjectId();
  const richIntroImgId = new mongoose.Types.ObjectId();

  const examDoc = {
    _id: examId,
    title: "Listening Lesson Practice",
    kind: "practice",
    status: "published",
    scoringMode: "raw",
    durationMinutes: 30,
    isPremium: false,
    contentRevision: 3,
    createdBy: teacherId,
    listeningAudioMediaId: {
      _id: audioMediaId,
      key: "uploads/audio/main.mp3",
      type: "audio",
      originalName: "main.mp3",
    },
    practiceFlow: {
      swapStep3And4: false,
      listeningIntroEndSeconds: 14,
    },
    sections: [
      {
        _id: sectionId,
        skill: "listening",
        part: 1,
        title: "Part 1",
        audioIntroEndSeconds: 11,
        mediaIds: [],
        questionGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "short_answer",
            instructions: "Answer",
            config: {},
            questions: [
              {
                _id: new mongoose.Types.ObjectId(),
                questionNumber: 1,
                prompt: "Main Q1",
                acceptedAnswers: ["library"],
                points: 1,
                explanation: "Audio says library at 0:25",
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ],
    lessonContent: {
      preVocabulary: {
        introText: "Key words before listening",
        introDoc: makeRichDoc(richIntroImgId.toString(), "Intro doc"),
        introImageMediaId: introImgId,
        cards: [
          {
            _id: card1Id,
            word: "sustainable",
            phonetic: "/səˈsteɪnəbl/",
            partOfSpeech: "adjective",
            meaning: "bền vững",
            audioMediaId: cardAudioId,
            imageMediaId: cardImgId,
          },
          {
            _id: card2Id,
            word: "commute",
            meaning: "đi làm hằng ngày",
          },
        ],
        warmupGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "multiple_choice_single",
            instructions: "Choose one",
            config: {
              options: [
                { id: "A", text: "bền vững" },
                { id: "B", text: "tạm thời" },
              ],
              secretInternalKey: "do-not-leak",
            },
            questions: [
              {
                _id: warmupQ1Id,
                questionNumber: 1,
                prompt: "Meaning of sustainable?",
                acceptedAnswers: ["A"],
                explanation: "Sustainable = bền vững",
                points: 1,
              },
            ],
          },
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "multiple_choice_multiple",
            instructions: "Choose TWO",
            config: {
              options: [
                { id: "A", text: "One" },
                { id: "B", text: "Two" },
                { id: "C", text: "Three" },
              ],
              maxSelections: 2,
            },
            questions: [
              {
                _id: warmupQ2Id,
                questionNumber: 2,
                prompt: "Pick 1st",
                acceptedAnswers: ["A"],
                explanation: "A is correct",
                points: 1,
              },
              {
                _id: warmupQ3Id,
                questionNumber: 3,
                prompt: "Pick 2nd",
                acceptedAnswers: ["C"],
                explanation: "C is correct",
                points: 1,
              },
            ],
          },
        ],
      },
      dictation: {
        segments: [
          {
            _id: seg1Id,
            sectionId,
            order: 1,
            speaker: "Tutor",
            startSec: 15,
            endSec: 25,
            clozeText: "Meet at {{b1}} near the {{b2}}.",
            blanks: [
              { key: "b1", acceptedAnswers: ["5 pm", "five pm"] },
              { key: "b2", acceptedAnswers: ["library"] },
            ],
          },
        ],
      },
      postVocabulary: {
        imageMatching: {
          showWordBank: true,
          items: [
            {
              _id: imgMatchId,
              cardId: card1Id,
              imageMediaId: imgMatchMediaId,
              acceptedAnswers: ["sustainable"],
            },
          ],
        },
        miniReading: {
          passageText: "Mini reading passage.",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "sentence_completion",
              instructions: "Max 2 words",
              config: { maxWords: 2 },
              questions: [
                {
                  _id: miniQ1Id,
                  questionNumber: 1,
                  prompt: "We need ____ energy.",
                  acceptedAnswers: ["sustainable"],
                  explanation: "Because of context",
                  points: 1,
                },
              ],
            },
          ],
        },
        exerciseGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "true_false_not_given",
            instructions: "TFNG",
            config: {},
            questions: [
              {
                _id: exQ1Id,
                questionNumber: 1,
                prompt: "Statement",
                acceptedAnswers: ["TRUE"],
                explanation: "Directly stated",
                points: 1,
              },
            ],
          },
        ],
        summaryWriting: {
          promptText: "Summarize the passage.",
          minWords: 100,
          maxWords: 120,
          outlineHints: ["Topic sentence"],
          targetCardIds: [card1Id],
        },
      },
    },
    postSubmissionResources: {
      solutionVideoUrl: "https://youtube.com/watch?v=abc",
      solutionDocumentMediaId: solDocId,
      solutionNotes: "Review notes",
      vocabularyItems: [{ _id: card1Id, word: "sustainable", meaning: "bền vững" }],
    },
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };

  return {
    examDoc,
    ids: {
      examId,
      teacherId,
      sectionId,
      audioMediaId,
      introImgId,
      card1Id,
      card2Id,
      cardAudioId,
      cardImgId,
      warmupQ1Id,
      warmupQ2Id,
      warmupQ3Id,
      seg1Id,
      imgMatchId,
      imgMatchMediaId,
      miniQ1Id,
      exQ1Id,
      solDocId,
      richIntroImgId,
    },
  };
}

function mockPresignForIds(ids: string[]) {
  const mediaDocs = ids.map((id, i) => ({
    _id: new mongoose.Types.ObjectId(id),
    key: `uploads/media-${i}-${id}.bin`,
    type: "image" as const,
    originalName: `file-${i}.bin`,
  }));
  vi.spyOn(MediaModel, "find").mockReturnValue({
    select: vi.fn().mockResolvedValue(mediaDocs),
  } as never);
  vi.spyOn(minioConfig, "presignGetObject").mockImplementation(
    async (key: string) => `https://cdn.example.com/presigned/${key}`
  );
}

describe("BE-3B Lesson Module & Helpers", () => {
  const originalEnablePremiumTiers = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    invalidateAuthUserCache();
    invalidateGraderScopeCache();
  });

  afterEach(() => {
    invalidateAuthUserCache();
    invalidateGraderScopeCache();
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS =
      originalEnablePremiumTiers;
    minioConfig.clearPresignCache();
    vi.restoreAllMocks();
  });

  describe("evaluateQuestionGroupsPerItem", () => {
    it("grades completion word limits, normalizer variants, and multiple_choice_multiple pools", () => {
      const q1Id = new mongoose.Types.ObjectId();
      const q2Id = new mongoose.Types.ObjectId();
      const q3Id = new mongoose.Types.ObjectId();
      const q4Id = new mongoose.Types.ObjectId();

      const groups = [
        {
          _id: new mongoose.Types.ObjectId(),
          groupType: "sentence_completion",
          instructions: "",
          config: { maxWords: 2 },
          questions: [
            {
              _id: q1Id,
              questionNumber: 1,
              prompt: "Q1",
              acceptedAnswers: ["solar power"],
              points: 1,
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          groupType: "multiple_choice_multiple",
          instructions: "Pick 2",
          config: {},
          questions: [
            {
              _id: q2Id,
              questionNumber: 2,
              prompt: "Q2",
              acceptedAnswers: ["A"],
              points: 1,
            },
            {
              _id: q3Id,
              questionNumber: 3,
              prompt: "Q3",
              acceptedAnswers: ["C"],
              points: 1,
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          groupType: "multiple_choice_single",
          instructions: "",
          config: { maxWords: 1 },
          questions: [
            {
              _id: q4Id,
              questionNumber: 4,
              prompt: "Q4",
              acceptedAnswers: ["Option B"],
              points: 1,
            },
          ],
        },
      ] as unknown as IQuestionGroup[];

      // Duplicate "A" in multi-select should only score once; word limit rejects 3 words in q1;
      // multiple_choice_single ignores maxWords
      const res = evaluateQuestionGroupsPerItem(groups, {
        [`q:${q1Id.toString()}`]: "very solar power",
        [q2Id.toString()]: "C",
        [q3Id.toString()]: "C",
        [q4Id.toString()]: "Option B",
      });

      expect(res.total).toBe(4);
      expect(res.correct).toBe(2);
      expect(res.results).toEqual([
        {
          questionId: q1Id.toString(),
          isCorrect: false,
          acceptedAnswers: ["solar power"],
        },
        {
          questionId: q2Id.toString(),
          isCorrect: true,
          acceptedAnswers: ["A"],
        },
        {
          questionId: q3Id.toString(),
          isCorrect: false,
          acceptedAnswers: ["C"],
        },
        {
          questionId: q4Id.toString(),
          isCorrect: true,
          acceptedAnswers: ["Option B"],
        },
      ]);
    });
  });

  describe("PATCH /api/exams/:id/lesson", () => {
    it("allows full teacher owner on published practice exam with attempts without bumping contentRevision", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const { token } = mockAuthUser("teacher", {
        id: ids.teacherId,
        teacherMode: "full",
      });

      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);
      mockPresignForIds([ids.imgMatchMediaId.toString()]);

      const res = await fetch(`${baseUrl}/api/exams/${ids.examId.toString()}/lesson`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          practiceFlow: { swapStep3And4: true, listeningIntroEndSeconds: 20 },
          audioIntroBySection: [{ sectionId: ids.sectionId.toString(), seconds: 12 }],
          lessonContent: {
            preVocabulary: {
              introText: "Updated intro",
              cards: [{ _id: ids.card1Id.toString(), word: "sustainable", meaning: "bền vững" }],
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: {
          lessonContent: unknown;
          practiceFlow: { swapStep3And4: boolean; listeningIntroEndSeconds: number };
          audioIntroBySection: Array<{ sectionId: string; seconds: number }>;
          steps: string[];
        };
      };
      expect(body.success).toBe(true);
      expect(body.data.practiceFlow.swapStep3And4).toBe(true);
      expect(body.data.practiceFlow.listeningIntroEndSeconds).toBe(20);
      expect(body.data.audioIntroBySection).toEqual([
        { sectionId: ids.sectionId.toString(), seconds: 12 },
      ]);
      expect(body.data.steps).toContain("pre_vocabulary");
      expect(examDoc.contentRevision).toBe(3);
      expect(examDoc.save).toHaveBeenCalledTimes(1);
    });

    it("blocks grader teacher (403 TEACHER_MODE_FORBIDDEN) and mock exams (400 LESSON_STEP_UNAVAILABLE)", async () => {
      const { examDoc, ids } = makePracticeListeningExam({ kind: "mock" });
      const { token: graderToken } = mockAuthUser("teacher", {
        id: ids.teacherId,
        teacherMode: "grader",
        teacherProfile: { mode: "grader" },
      });

      const graderRes = await fetch(`${baseUrl}/api/exams/${ids.examId.toString()}/lesson`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${graderToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ practiceFlow: { swapStep3And4: true } }),
      });
      expect(graderRes.status).toBe(403);
      const graderBody = (await graderRes.json()) as { error: { code: string } };
      expect(graderBody.error.code).toBe("TEACHER_MODE_FORBIDDEN");

      const { token: fullToken } = mockAuthUser("teacher", {
        id: ids.teacherId,
        teacherMode: "full",
      });
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);

      const mockRes = await fetch(`${baseUrl}/api/exams/${ids.examId.toString()}/lesson`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${fullToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ practiceFlow: { swapStep3And4: true } }),
      });
      expect(mockRes.status).toBe(400);
      const mockBody = (await mockRes.json()) as { error: { code: string } };
      expect(mockBody.error.code).toBe("LESSON_STEP_UNAVAILABLE");

      const { token: studentToken } = mockAuthUser("student");
      const studentRes = await fetch(`${baseUrl}/api/exams/${ids.examId.toString()}/lesson`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${studentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ practiceFlow: { swapStep3And4: true } }),
      });
      expect(studentRes.status).toBe(403);
    });
  });

  describe("GET /api/practice/exams/:examId/lesson/pre & POST .../warmup/check", () => {
    it("returns presigned cards, richMedia, and stripped warmupGroups without acceptedAnswers or explanation", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const { token } = mockAuthUser("student");

      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);
      mockPresignForIds([
        ids.introImgId.toString(),
        ids.cardAudioId.toString(),
        ids.cardImgId.toString(),
        ids.richIntroImgId.toString(),
      ]);

      const res = await fetch(
        `${baseUrl}/api/practice/exams/${ids.examId.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("acceptedAnswers");
      expect(text).not.toContain("explanation");
      expect(text).not.toContain("do-not-leak");

      const body = JSON.parse(text) as {
        data: {
          steps: string[];
          practiceFlow: { swapStep3And4: boolean; listeningIntroEndSeconds: number };
          preVocabulary: {
            introImageUrl: string;
            richMedia: Record<string, string>;
            cards: Array<{ word: string; audioUrl?: string; imageUrl?: string }>;
            warmupGroups: Array<{ config: Record<string, unknown>; questions: unknown[] }>;
          };
        };
      };
      expect(body.data.steps).toEqual([
        "pre_vocabulary",
        "attempt",
        "dictation",
        "resources",
        "post_vocabulary",
      ]);
      expect(body.data.preVocabulary.introImageUrl).toContain("https://cdn.example.com/presigned/");
      expect(body.data.preVocabulary.richMedia[ids.richIntroImgId.toString()]).toContain(
        "https://cdn.example.com/presigned/"
      );
      expect(body.data.preVocabulary.cards[0]?.audioUrl).toContain(
        "https://cdn.example.com/presigned/"
      );
      expect(body.data.preVocabulary.cards[0]?.imageUrl).toContain(
        "https://cdn.example.com/presigned/"
      );
      expect(body.data.preVocabulary.warmupGroups).toHaveLength(2);
    });

    it("enforces isPremium when ENABLE_PREMIUM_TIERS=true matching startAttempt", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const { examDoc, ids } = makePracticeListeningExam({ isPremium: true });
      const { token: freeToken } = mockAuthUser("student", { accountTier: "free" });

      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);

      const denied = await fetch(
        `${baseUrl}/api/practice/exams/${ids.examId.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${freeToken}` } }
      );
      expect(denied.status).toBe(403);
      const deniedBody = (await denied.json()) as { error: { code: string } };
      expect(deniedBody.error.code).toBe("PREMIUM_REQUIRED");

      const { token: proToken } = mockAuthUser("student", { accountTier: "premium" });
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);
      mockPresignForIds([
        ids.introImgId.toString(),
        ids.cardAudioId.toString(),
        ids.cardImgId.toString(),
        ids.richIntroImgId.toString(),
      ]);

      const allowed = await fetch(
        `${baseUrl}/api/practice/exams/${ids.examId.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${proToken}` } }
      );
      expect(allowed.status).toBe(200);
    });

    it("grades warmup answers via evaluateQuestionGroupsPerItem", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const { token } = mockAuthUser("student");

      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(examDoc as never);

      const res = await fetch(
        `${baseUrl}/api/practice/exams/${ids.examId.toString()}/lesson/warmup/check`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            answers: [
              { questionId: ids.warmupQ1Id.toString(), value: "A" },
              { questionId: ids.warmupQ2Id.toString(), value: "C" },
              { questionId: ids.warmupQ3Id.toString(), value: "C" },
            ],
          }),
        }
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: {
          correct: number;
          total: number;
          results: Array<{ questionId: string; isCorrect: boolean; acceptedAnswers: string[] }>;
        };
      };
      expect(body.data.total).toBe(3);
      expect(body.data.correct).toBe(2);
      expect(body.data.results.find((r) => r.questionId === ids.warmupQ1Id.toString())).toEqual({
        questionId: ids.warmupQ1Id.toString(),
        isCorrect: true,
        acceptedAnswers: ["A"],
      });
    });
  });

  describe("GET /api/attempts/:id/lesson, PATCH .../progress, POST .../check", () => {
    it("returns stripped dictation blankKeys, stripped postVocabulary, presigned audio/media, and progress", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student");

      const attemptDoc = {
        _id: attemptId,
        studentId,
        examId: ids.examId,
        examKind: "practice",
        practiceMode: "premium",
        status: "submitted",
        assignmentId: null,
        resultDetails: [{ explanation: "Audio says library" }],
      };

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([
        ids.audioMediaId.toString(),
        ids.introImgId.toString(),
        ids.cardAudioId.toString(),
        ids.cardImgId.toString(),
        ids.imgMatchMediaId.toString(),
        ids.solDocId.toString(),
        ids.richIntroImgId.toString(),
      ]);

      const res = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain("five pm");
      expect(rawText).not.toContain("Because of context");
      expect(rawText).not.toContain("Directly stated");

      const body = JSON.parse(rawText) as {
        data: {
          steps: string[];
          currentStep: string;
          audio: { kind: string; url: string; introEndSeconds: number };
          dictation: {
            segments: Array<{
              id: string;
              blankKeys: string[];
              blanks?: unknown;
            }>;
          };
          postVocabulary: {
            imageMatching: {
              showWordBank: boolean;
              items: Array<{ id: string; imageUrl: string; acceptedAnswers?: unknown }>;
            };
            miniReading: { questionGroups: Array<{ questions: Array<{ acceptedAnswers?: unknown }> }> };
            exerciseGroups: Array<{ questions: Array<{ acceptedAnswers?: unknown }> }>;
          };
          resources: { solutionVideoUrl?: string; solutionDocumentUrl?: string } | null;
        };
      };

      expect(body.data.steps).toEqual([
        "pre_vocabulary",
        "attempt",
        "dictation",
        "resources",
        "post_vocabulary",
      ]);
      expect(body.data.currentStep).toBe("dictation");
      expect(body.data.audio.kind).toBe("shared");
      expect(body.data.audio.introEndSeconds).toBe(14);
      expect(body.data.audio.url).toContain("https://cdn.example.com/presigned/");
      expect(body.data.dictation.segments[0]?.blankKeys).toEqual(["b1", "b2"]);
      expect(body.data.dictation.segments[0]?.blanks).toBeUndefined();
      expect(body.data.postVocabulary.imageMatching.items[0]?.imageUrl).toContain(
        "https://cdn.example.com/presigned/"
      );
      expect(body.data.postVocabulary.imageMatching.items[0]?.acceptedAnswers).toBeUndefined();
      expect(
        body.data.postVocabulary.miniReading.questionGroups[0]?.questions[0]?.acceptedAnswers
      ).toBeUndefined();
      expect(body.data.resources?.solutionDocumentUrl).toContain(
        "https://cdn.example.com/presigned/"
      );
    });

    it("returns 400 EXAM_NOT_SUBMITTED for in_progress attempt and 403 SCORE_HIDDEN when showScoreAfterSubmit is false", async () => {
      const attemptId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student");

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          status: "in_progress",
          assignmentId: null,
        }),
      } as never);

      const inProgressRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(inProgressRes.status).toBe(400);
      expect(((await inProgressRes.json()) as { error: { code: string } }).error.code).toBe(
        "EXAM_NOT_SUBMITTED"
      );

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          status: "submitted",
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        }),
      } as never);

      const hiddenRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(hiddenRes.status).toBe(403);
      expect(((await hiddenRes.json()) as { error: { code: string } }).error.code).toBe(
        "SCORE_HIDDEN"
      );
    });

    it("locks resources (resources: null) when ENABLE_PREMIUM_TIERS=true and practiceMode=free without assignment", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student", { accountTier: "free" });

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          practiceMode: "free",
          status: "submitted",
          assignmentId: null,
          resultDetails: [],
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([
        ids.audioMediaId.toString(),
        ids.introImgId.toString(),
        ids.cardAudioId.toString(),
        ids.cardImgId.toString(),
        ids.imgMatchMediaId.toString(),
        ids.richIntroImgId.toString(),
      ]);

      const res = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { resources: unknown; resourcesLocked?: boolean };
      };
      expect(body.data.resources).toBeNull();
      expect(body.data.resourcesLocked).toBe(true);
    });

    it("allows grader teacher in scope (200) and blocks out-of-scope teacher (403) on GET /api/attempts/:id/lesson", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const graderId = new mongoose.Types.ObjectId();

      const { token: graderToken } = mockAuthUser("teacher", {
        id: graderId,
        teacherMode: "grader",
        teacherProfile: {
          mode: "grader",
          assignedStudentIds: [studentId],
          assignedClassIds: [],
          canGradeWriting: true,
          canGradeSpeaking: false,
        },
      });

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: null,
          resultDetails: [],
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([ids.audioMediaId.toString()]);

      const okRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${graderToken}` },
      });
      expect(okRes.status).toBe(200);

      // Out-of-scope teacher
      const outsiderId = new mongoose.Types.ObjectId();
      const { token: outsiderToken } = mockAuthUser("teacher", {
        id: outsiderId,
        teacherMode: "full",
      });
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: null,
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({ createdBy: ids.teacherId }),
        }),
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);

      const deniedRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      expect(deniedRes.status).toBe(403);
    });

    it("updates LessonProgress, filters summaryUsedCardIds to valid targetCardIds, and sets completedAt when post steps finish", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student");
      const staleCardId = new mongoose.Types.ObjectId();

      const attemptDoc = {
        _id: attemptId,
        studentId,
        examId: ids.examId,
        examKind: "practice",
        status: "submitted",
        assignmentId: null,
        resultDetails: [{ explanation: "Has exp" }],
      };

      let savedDoc: Record<string, unknown> | null = {
        attemptId,
        studentId,
        examId: ids.examId,
        currentStep: "dictation",
        completedSteps: ["dictation", "resources"],
        dictation: { answers: new Map() },
        postVocabulary: { answers: new Map() },
      };

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(savedDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOneAndUpdate").mockImplementation(((
        _filter: unknown,
        update: { $set?: Record<string, unknown> }
      ) => {
        savedDoc = { ...(savedDoc ?? {}), ...(update.$set ?? {}) };
        return {
          lean: vi.fn().mockResolvedValue(savedDoc),
        } as never;
      }) as never);

      const res = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson/progress`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          currentStep: "post_vocabulary",
          completedStep: "post_vocabulary",
          summaryText: "A concise summary text.",
          summaryUsedCardIds: [ids.card1Id.toString(), staleCardId.toString()],
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: {
          progress: {
            currentStep: string;
            completedSteps: string[];
            completedAt: string | null;
            postVocabulary: {
              summaryText: string;
              summaryUsedCardIds: string[];
            };
          };
        };
      };
      expect(body.data.progress.currentStep).toBe("post_vocabulary");
      expect(body.data.progress.completedSteps).toEqual([
        "dictation",
        "resources",
        "post_vocabulary",
      ]);
      expect(body.data.progress.completedAt).toBeTruthy();
      expect(body.data.progress.postVocabulary.summaryText).toBe("A concise summary text.");
      expect(body.data.progress.postVocabulary.summaryUsedCardIds).toEqual([
        ids.card1Id.toString(),
      ]);
    });

    it("checks dictation and post_vocabulary answers, and returns 400 LESSON_STEP_UNAVAILABLE for unavailable step", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const { id: studentId, token } = mockAuthUser("student");

      const attemptDoc = {
        _id: attemptId,
        studentId,
        examId: ids.examId,
        examKind: "practice",
        status: "submitted",
        assignmentId: null,
        resultDetails: [],
      };

      // 1) Dictation check
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(LessonProgressModel, "findOneAndUpdate").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({}),
      } as never);

      const dictRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson/check`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          step: "dictation",
          answers: {
            [`${ids.seg1Id.toString()}:b1`]: "five pm",
            [`${ids.seg1Id.toString()}:b2`]: "Library", // case-sensitive mismatch per normalizeAnswer
          },
        }),
      });

      expect(dictRes.status).toBe(200);
      const dictBody = (await dictRes.json()) as {
        data: {
          correct: number;
          total: number;
          results: Array<{ key: string; isCorrect: boolean; acceptedAnswers: string[] }>;
        };
      };
      expect(dictBody.data).toEqual({
        correct: 1,
        total: 2,
        results: [
          {
            key: `${ids.seg1Id.toString()}:b1`,
            isCorrect: true,
            acceptedAnswers: ["5 pm", "five pm"],
          },
          {
            key: `${ids.seg1Id.toString()}:b2`,
            isCorrect: false,
            acceptedAnswers: ["library"],
          },
        ],
      });

      // 2) Post-vocabulary check (img: + q: + ignore summaryWriting)
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(LessonProgressModel, "findOneAndUpdate").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({}),
      } as never);

      const postRes = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson/check`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          step: "post_vocabulary",
          answers: {
            [`img:${ids.imgMatchId.toString()}`]: "sustainable",
            [`q:${ids.miniQ1Id.toString()}`]: "very sustainable energy", // exceeds maxWords: 2
            [`q:${ids.exQ1Id.toString()}`]: "TRUE",
          },
        }),
      });

      expect(postRes.status).toBe(200);
      const postBody = (await postRes.json()) as {
        data: {
          correct: number;
          total: number;
          results: Array<{ key: string; isCorrect: boolean; acceptedAnswers: string[] }>;
        };
      };
      expect(postBody.data.total).toBe(3);
      expect(postBody.data.correct).toBe(2);
      expect(postBody.data.results).toEqual([
        {
          key: `img:${ids.imgMatchId.toString()}`,
          isCorrect: true,
          acceptedAnswers: ["sustainable"],
        },
        {
          key: `q:${ids.miniQ1Id.toString()}`,
          isCorrect: false,
          acceptedAnswers: ["sustainable"],
        },
        {
          key: `q:${ids.exQ1Id.toString()}`,
          isCorrect: true,
          acceptedAnswers: ["TRUE"],
        },
      ]);

      // 3) Unavailable step on Reading exam (dictation)
      const readingExam = {
        ...examDoc,
        listeningAudioMediaId: undefined,
        sections: [
          {
            _id: new mongoose.Types.ObjectId(),
            skill: "reading",
            part: 1,
            title: "Passage 1",
            mediaIds: [],
            questionGroups: [],
          },
        ],
      } as unknown as IExam;
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(readingExam),
      } as never);

      const unavailRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson/check`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ step: "dictation", answers: {} }),
        }
      );
      expect(unavailRes.status).toBe(400);
      expect(((await unavailRes.json()) as { error: { code: string } }).error.code).toBe(
        "LESSON_STEP_UNAVAILABLE"
      );

      // 4) Section-level audio + mock exam isolation on GET /api/attempts/:id/lesson
      const sectionAudioId = new mongoose.Types.ObjectId();
      const sectionAudioExam = {
        ...examDoc,
        listeningAudioMediaId: undefined,
        sections: [
          {
            _id: ids.sectionId,
            skill: "listening",
            part: 1,
            title: "Part 1",
            audioIntroEndSeconds: 9,
            mediaIds: [
              {
                _id: sectionAudioId,
                key: "uploads/audio/part1.mp3",
                type: "audio",
                originalName: "part1.mp3",
              },
            ],
            questionGroups: [],
          },
        ],
      } as unknown as IExam;
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(attemptDoc),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(sectionAudioExam),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([sectionAudioId.toString()]);

      const secAudioRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(secAudioRes.status).toBe(200);
      const secAudioBody = (await secAudioRes.json()) as {
        data: {
          audio: {
            kind: string;
            introEndSeconds: number;
            tracks: Array<{ sectionId: string; introEndSeconds: number; url: string }>;
          };
        };
      };
      expect(secAudioBody.data.audio.kind).toBe("section");
      expect(secAudioBody.data.audio.introEndSeconds).toBe(9);
      expect(secAudioBody.data.audio.tracks).toHaveLength(1);
      expect(secAudioBody.data.audio.tracks[0]?.sectionId).toBe(ids.sectionId.toString());

      // 5) Mock attempt on GET /api/attempts/:id/lesson
      const mockExam = { ...examDoc, kind: "mock" } as unknown as IExam;
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({ ...attemptDoc, examKind: "mock" }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(mockExam),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);

      const mockLessonRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(mockLessonRes.status).toBe(200);
      const mockLessonBody = (await mockLessonRes.json()) as {
        data: { steps: string[]; dictation: unknown; postVocabulary: unknown; resources: unknown };
      };
      expect(mockLessonBody.data.steps).toEqual(["attempt"]);
      expect(mockLessonBody.data.dictation).toBeNull();
      expect(mockLessonBody.data.postVocabulary).toBeNull();
      expect(mockLessonBody.data.resources).toBeNull();
    });
  });

  describe("getAttemptResult postLessonSteps", () => {
    it("computes swapped postLessonSteps when showScore=true and returns [] when showScore=false", async () => {
      const { examDoc, ids } = makePracticeListeningExam({
        practiceFlow: { swapStep3And4: true },
      });
      const attemptId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();

      vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(1 as never);
      vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
      mockPresignForIds([ids.solDocId.toString(), ids.richIntroImgId.toString()]);

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: null,
          answers: [],
          scores: { listeningRaw: 1 },
          resultDetails: [
            {
              questionId: new mongoose.Types.ObjectId(),
              questionNumber: 1,
              skill: "listening",
              studentAnswer: "library",
              acceptedAnswers: ["library"],
              isCorrect: true,
              explanation: "Explained",
            },
          ],
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(examDoc) }),
      } as never);

      const visible = await getAttemptResult(attemptId.toString(), {
        id: studentId.toString(),
        role: "student",
      });
      expect(visible.postLessonSteps).toEqual(["resources", "dictation", "post_vocabulary"]);

      // When showScoreAfterSubmit=false -> postLessonSteps is []
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
          answers: [],
          scores: { listeningRaw: 1 },
          resultDetails: [
            {
              questionId: new mongoose.Types.ObjectId(),
              questionNumber: 1,
              skill: "listening",
              studentAnswer: "library",
              acceptedAnswers: ["library"],
              isCorrect: true,
              explanation: "Explained",
            },
          ],
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(examDoc) }),
      } as never);

      const hidden = await getAttemptResult(attemptId.toString(), {
        id: studentId.toString(),
        role: "student",
      });
      expect(hidden.showScore).toBe(false);
      expect(hidden.postLessonSteps).toEqual([]);
    });

    it("keeps sections.mediaIds in projection when !hasSnapshot so legacy per-section audio enables dictation step", async () => {
      vi.spyOn(MediaModel, "exists").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
      const { examDoc, ids } = makePracticeListeningExam({
        listeningAudioMediaId: undefined,
        sections: [
          {
            _id: new mongoose.Types.ObjectId(),
            skill: "listening",
            part: 1,
            title: "Part 1",
            mediaIds: [new mongoose.Types.ObjectId()],
            questionGroups: [],
          },
        ],
      });
      const attemptId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();

      vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(1 as never);
      vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
      mockPresignForIds([ids.solDocId.toString()]);

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: null,
          answers: [],
          scores: { listeningRaw: 0 },
          resultDetails: [],
        }),
      } as never);

      const selectSpy = vi.fn().mockImplementation((proj: string) => {
        const projectedExam =
          typeof proj === "string" && proj.includes("-sections.mediaIds")
            ? {
                ...examDoc,
                sections: (examDoc.sections as Array<Record<string, unknown>>).map(
                  ({ mediaIds: _omitted, ...rest }) => rest
                ),
              }
            : examDoc;
        return {
          lean: vi.fn().mockResolvedValue(projectedExam),
        };
      });
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: selectSpy,
      } as never);

      const res = await getAttemptResult(attemptId.toString(), {
        id: studentId.toString(),
        role: "student",
      });

      expect(selectSpy).toHaveBeenCalled();
      expect(String(selectSpy.mock.calls[0]?.[0] ?? "")).not.toContain("-sections.mediaIds");
      expect(res.postLessonSteps).toContain("dictation");
    });
  });

  describe("deleteMedia lessonContent protection", () => {
    it("includes direct lessonContent media paths in ExamModel.exists query", async () => {
      const teacherId = new mongoose.Types.ObjectId().toString();
      const mediaId = new mongoose.Types.ObjectId().toString();

      vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
        _id: mediaId,
        uploadedBy: new mongoose.Types.ObjectId(teacherId),
        key: "uploads/image/lesson.png",
      } as never);
      vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
      const examExists = vi.spyOn(ExamModel, "exists").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
      });
      vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);

      await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(/đang được/);

      const queryStr = JSON.stringify(examExists.mock.calls.at(-1)?.[0]);
      expect(queryStr).toContain("lessonContent.preVocabulary.introImageMediaId");
      expect(queryStr).toContain("lessonContent.preVocabulary.cards.audioMediaId");
      expect(queryStr).toContain("lessonContent.preVocabulary.cards.imageMediaId");
      expect(queryStr).toContain("lessonContent.postVocabulary.imageMatching.items.imageMediaId");
    });
  });

  describe("Phase 10 Pro access & FREE lesson step gating", () => {
    const originalTierFlag = env.ENABLE_PREMIUM_TIERS;

    afterEach(() => {
      env.ENABLE_PREMIUM_TIERS = originalTierFlag;
    });

    it("skips pre_vocabulary, dictation, and post_vocabulary for FREE users when ENABLE_PREMIUM_TIERS=true", async () => {
      env.ENABLE_PREMIUM_TIERS = true;
      const { id: studentId, token } = mockAuthUser("student", { accountTier: "free" });
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();

      vi.spyOn(ExamModel, "findById").mockImplementation((() => {
        const res = Promise.resolve(examDoc) as Promise<typeof examDoc> & {
          populate: () => Promise<typeof examDoc>;
          select: () => { lean: () => Promise<typeof examDoc> };
          lean: () => Promise<typeof examDoc>;
        };
        res.populate = vi.fn().mockResolvedValue(examDoc);
        res.select = vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(examDoc) });
        res.lean = vi.fn().mockResolvedValue(examDoc);
        return res;
      }) as never);
      vi.spyOn(AttemptModel, "findById").mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: examDoc._id,
          examKind: "practice",
          practiceMode: "free",
          status: "submitted",
          assignmentId: null,
          answers: [],
          resultDetails: [],
        }),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValue({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([]);
      vi.spyOn(minioConfig, "presignGetObject").mockResolvedValue(
        "https://minio.local/signed"
      );

      const preRes = await fetch(
        `${baseUrl}/api/practice/exams/${examDoc._id.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(preRes.status).toBe(200);
      const preBody = (await preRes.json()) as {
        data: { steps: string[]; preVocabulary: unknown; preVocabularyLocked?: boolean };
      };
      expect(preBody.data.steps).toEqual(["attempt", "resources"]);
      expect(preBody.data.preVocabulary).toBeNull();
      expect(preBody.data.preVocabularyLocked).toBe(true);

      const warmupRes = await fetch(
        `${baseUrl}/api/practice/exams/${examDoc._id.toString()}/lesson/warmup/check`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ answers: [] }),
        }
      );
      expect(warmupRes.status).toBe(403);
      const warmupBody = (await warmupRes.json()) as { error: { code: string } };
      expect(warmupBody.error.code).toBe("PREMIUM_REQUIRED");

      const lessonRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(lessonRes.status).toBe(200);
      const lessonBody = (await lessonRes.json()) as {
        data: { steps: string[]; resourcesLocked: boolean };
      };
      expect(lessonBody.data.steps).toEqual(["attempt", "resources"]);
      expect(lessonBody.data.resourcesLocked).toBe(true);

      const progressRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson/progress`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ currentStep: "dictation" }),
        }
      );
      expect(progressRes.status).toBe(400);
      const progressBody = (await progressRes.json()) as { error: { code: string } };
      expect(progressBody.error.code).toBe("LESSON_STEP_UNAVAILABLE");

      const checkRes = await fetch(
        `${baseUrl}/api/attempts/${attemptId.toString()}/lesson/check`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            step: "dictation",
            answers: { [`${ids.seg1Id.toString()}:b1`]: "hi" },
          }),
        }
      );
      expect(checkRes.status).toBe(400);
      const checkBody = (await checkRes.json()) as { error: { code: string } };
      expect(checkBody.error.code).toBe("LESSON_STEP_UNAVAILABLE");
    });

    it("grants Pro lesson access during active proTrialEndsAt and blocks expired proExpiresAt", async () => {
      env.ENABLE_PREMIUM_TIERS = true;
      const { examDoc } = makePracticeListeningExam({ isPremium: true });

      vi.spyOn(ExamModel, "findById").mockImplementation((() => {
        const res = Promise.resolve(examDoc) as Promise<typeof examDoc> & {
          populate: () => Promise<typeof examDoc>;
          select: () => { lean: () => Promise<typeof examDoc> };
          lean: () => Promise<typeof examDoc>;
        };
        res.populate = vi.fn().mockResolvedValue(examDoc);
        res.select = vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(examDoc) });
        res.lean = vi.fn().mockResolvedValue(examDoc);
        return res;
      }) as never);
      mockPresignForIds([]);
      vi.spyOn(minioConfig, "presignGetObject").mockResolvedValue(
        "https://minio.local/signed"
      );

      const trialAuth = mockAuthUser("student", {
        accountTier: "free",
        proTrialEndsAt: new Date(Date.now() + 3_600_000),
      });
      const trialRes = await fetch(
        `${baseUrl}/api/practice/exams/${examDoc._id.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${trialAuth.token}` } }
      );
      expect(trialRes.status).toBe(200);
      const trialBody = (await trialRes.json()) as { data: { steps: string[] } };
      expect(trialBody.data.steps).toEqual([
        "pre_vocabulary",
        "attempt",
        "dictation",
        "resources",
        "post_vocabulary",
      ]);

      const expiredProAuth = mockAuthUser("student", {
        accountTier: "premium",
        proExpiresAt: new Date(Date.now() - 3_600_000),
      });
      const expiredRes = await fetch(
        `${baseUrl}/api/practice/exams/${examDoc._id.toString()}/lesson/pre`,
        { headers: { Authorization: `Bearer ${expiredProAuth.token}` } }
      );
      expect(expiredRes.status).toBe(403);
      const expiredBody = (await expiredRes.json()) as { error: { code: string } };
      expect(expiredBody.error.code).toBe("PREMIUM_REQUIRED");
    });

    it("passes _id: loadedAttempt._id to assertTeacherCanViewAttempt so paid-request grader can access GET /api/attempts/:id/lesson", async () => {
      const { examDoc, ids } = makePracticeListeningExam();
      const attemptId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const graderId = new mongoose.Types.ObjectId();

      const { token: graderToken } = mockAuthUser("teacher", {
        id: graderId,
        teacherMode: "grader",
        teacherProfile: {
          mode: "grader",
          assignedStudentIds: [],
          assignedClassIds: [],
          canGradeWriting: true,
          canGradeSpeaking: false,
          canGradePaidRequests: true,
        },
      });
      vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
        mode: "grader",
        studentIds: [],
        classIds: [],
        canGradeWriting: true,
        canGradeSpeaking: false,
        canGradePaidRequests: true,
      });
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: attemptId,
          studentId,
          examId: ids.examId,
          examKind: "practice",
          status: "submitted",
          assignmentId: null,
          resultDetails: [],
        }),
      } as never);
      vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: new mongoose.Types.ObjectId(),
            attemptId,
            skill: "writing",
          }),
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue(examDoc),
      } as never);
      vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      mockPresignForIds([ids.audioMediaId.toString()]);

      const res = await fetch(`${baseUrl}/api/attempts/${attemptId.toString()}/lesson`, {
        headers: { Authorization: `Bearer ${graderToken}` },
      });
      expect(res.status).toBe(200);
    });
  });
});
