import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../common/middlewares/auth.middleware.js";
import { errorHandler } from "../common/middlewares/errorHandler.js";
import { env } from "../config/env.js";
import * as minioConfig from "../config/minio.js";
import { signAccessToken } from "./auth/auth.service.js";
import { GradingClaimModel } from "./grading/grading-claim.model.js";
import { SpeakingEvaluationModel } from "./speaking/speaking-evaluation.model.js";
import { speakingRoutes } from "./speaking/speaking.routes.js";
import { assertAttemptScoreVisible, shouldHideEntranceMilestoneForStudent } from "../common/utils/score-visibility.util.js";
import { canGradeAttempt, getTeacherAttemptScope } from "../common/utils/attempt-access.util.js";
import { AiJobModel, type IAiJob } from "./ai-gateway/ai-job.model.js";
import { AiJobWorker } from "./ai-gateway/ai-job.worker.js";
import type { AiQuotaService } from "./ai-gateway/ai-quota.service.js";
import { AttemptModel } from "./attempts/attempt.model.js";
import { ClassModel } from "./classes/class.model.js";
import { AssignmentModel } from "./assignments/assignment.model.js";
import { ExamModel } from "./exams/exam.model.js";
import * as examService from "./exams/exam.service.js";
import { MediaModel } from "./media/media.model.js";
import { deleteMedia } from "./media/media.service.js";
import { QuestionModel } from "./questions/question.model.js";
import * as questionService from "./questions/question.service.js";
import { PlacementInvitationModel } from "./placement/placement-invitation.model.js";
import { PlacementResultModel } from "./placement/placement-result.model.js";
import { TeacherGradingRequestModel } from "./billing/teacher-grading-request.model.js";
import { UserModel, type IUser } from "./users/user.model.js";
import { toSafeUser } from "./users/user.serializer.js";
import { CourseModel } from "./courses/course.model.js";
import { CourseChapterModel } from "./courses/course-chapter.model.js";
import { CourseLessonModel } from "./courses/course-lesson.model.js";
import { CourseEnrollmentModel } from "./courses/course-enrollment.model.js";
import { CourseLessonProgressModel } from "./courses/course-lesson-progress.model.js";
import {
  createLesson,
  hasStudentCourseAccess,
  updateLessonProgress,
} from "./courses/course.service.js";
import { LessonProgressModel } from "./lesson/lesson-progress.model.js";
import { getAttemptLesson } from "./lesson/lesson.service.js";
import { CollectionModel } from "./collections/collection.model.js";
import { UserVocabularyModel } from "./vocabulary/user-vocabulary.model.js";
import { SpeakingRecordingModel } from "./speaking/speaking-recording.model.js";
import { ExamImportJobModel } from "./exam-import/exam-import-job.model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Phase 12 audit fixes — Backend data integrity, RBAC & security", () => {
  const origPremium = env.ENABLE_PREMIUM_TIERS;

  afterEach(() => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origPremium;
  });

  it("#8.2 AiJobWorker does NOT double-release quota when job was cancelled while running", async () => {
    const releaseSpy = vi.fn().mockResolvedValue(undefined);
    const commitSpy = vi.fn().mockResolvedValue(undefined);
    const fakeQuota = {
      reserve: vi.fn(),
      commit: commitSpy,
      release: releaseSpy,
    } as unknown as AiQuotaService;

    const worker = new AiJobWorker({ quotaService: fakeQuota });
    worker.registerHandler("writing_feedback", async () => ({
      collection: "aiwritingfeedbacks",
      id: new mongoose.Types.ObjectId(),
    }));

    // Simulate job cancelled while running: findOneAndUpdate({ status: "running" }) returns null
    vi.spyOn(AiJobModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);

    await worker.processJob({
      _id: new mongoose.Types.ObjectId(),
      type: "writing_feedback",
      status: "running",
      requestedBy: new mongoose.Types.ObjectId(),
      targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
      quotaReservationId: "res-cancelled-while-running",
      attempts: 1,
    } as unknown as IAiJob);

    expect(commitSpy).not.toHaveBeenCalled();
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  it("#8.3 Question bank maps & serializes speakingSupport and protects sampleAnswerImageMediaId from deleteMedia", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const sampleImgId = new mongoose.Types.ObjectId();
    const sampleDocImgId = new mongoose.Types.ObjectId();
    const sampleAudioId = new mongoose.Types.ObjectId();

    const richIds = questionService.collectQuestionRichMediaIds({
      config: {
        sampleAnswerImageMediaId: sampleImgId.toString(),
        sampleAnswerDoc: {
          type: "doc",
          content: [{ type: "image", attrs: { mediaId: sampleDocImgId.toString() } }],
        },
      },
      questions: [
        {
          speakingSupport: {
            sampleAnswerAudioMediaId: sampleAudioId.toString(),
          },
        },
      ],
    });
    const richIdStrings = richIds.map((id) => id.toString());
    expect(richIdStrings).toContain(sampleImgId.toString());
    expect(richIdStrings).toContain(sampleDocImgId.toString());
    expect(richIdStrings).toContain(sampleAudioId.toString());

    let capturedCreateArg: Record<string, unknown> | null = null;
    vi.spyOn(QuestionModel, "create").mockImplementationOnce((async (doc: Record<string, unknown>) => {
      capturedCreateArg = doc;
      return {
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        questions: (doc.questions as Array<Record<string, unknown>>).map((q) => ({
          _id: new mongoose.Types.ObjectId(),
          ...q,
        })),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never;
    }) as never);

    const created = await questionService.create(
      {
        skill: "speaking",
        part: 2,
        groupType: "speaking_part_2",
        instructions: "Speak for 2 minutes",
        config: { sampleAnswerImageMediaId: sampleImgId.toString() },
        questions: [
          {
            prompt: "Describe a memorable trip",
            acceptedAnswers: [],
            points: 1,
            mediaIds: [],
            speakingSupport: {
              sampleAnswerText: "Last summer I visited Da Nang...",
              sampleAnswerAudioMediaId: sampleAudioId.toString(),
              suggestedVocabulary: ["breathtaking", "itinerary"],
            },
          },
        ],
      },
      teacherId.toString()
    );

    expect(capturedCreateArg).not.toBeNull();
    expect(created.questions[0]?.speakingSupport?.sampleAnswerText).toBe(
      "Last summer I visited Da Nang..."
    );
    expect(created.questions[0]?.speakingSupport?.sampleAnswerAudioMediaId).toBe(
      sampleAudioId.toString()
    );

    // deleteMedia checks config.sampleAnswerImageMediaId on QuestionModel
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: sampleImgId,
      key: "uploads/image/sample.png",
      uploadedBy: teacherId,
    } as never);
    const questionExistsSpy = vi
      .spyOn(QuestionModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamImportJobModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValueOnce(null);

    await expect(
      deleteMedia(sampleImgId.toString(), teacherId.toString(), "teacher")
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "MEDIA_IN_USE" });

    expect(questionExistsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        $or: expect.arrayContaining([
          { "config.sampleAnswerImageMediaId": sampleImgId.toString() },
        ]),
      })
    );
  });

  it("#10.1 assertAttemptScoreVisible blocks student on hidden placement attempt (visibleToStudent=false) and allows teacher", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    vi.spyOn(PlacementResultModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);
    vi.spyOn(PlacementInvitationModel, "exists").mockResolvedValueOnce(null);

    await expect(
      assertAttemptScoreVisible(
        { _id: attemptId, examPurpose: "placement" },
        { id: new mongoose.Types.ObjectId().toString(), role: "student" }
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "SCORE_HIDDEN",
    });

    await expect(
      assertAttemptScoreVisible(
        { _id: attemptId, examPurpose: "placement" },
        { id: new mongoose.Types.ObjectId().toString(), role: "teacher" }
      )
    ).resolves.toBeUndefined();
  });

  it("#10.2 toSafeUser hides entrance milestone when student latest PlacementResult has visibleToStudent=false", async () => {
    const studentId = new mongoose.Types.ObjectId();
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({ visibleToStudent: false }),
        }),
      }),
    } as never);

    const shouldHide = await shouldHideEntranceMilestoneForStudent(studentId);
    expect(shouldHide).toBe(true);

    const safe = toSafeUser(
      {
        _id: studentId,
        email: "hidden-placement@test.com",
        fullName: "Hidden Placement",
        role: "student",
        status: "active",
        milestoneTests: [
          { milestoneKey: "entrance", listening: 7.0, reading: 7.5 },
          { milestoneKey: "midterm", listening: 6.5, reading: 6.5 },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as IUser,
      { hideEntranceMilestone: shouldHide }
    );

    expect(safe.milestoneTests.map((m) => m.milestoneKey)).toEqual(["midterm"]);
  });

  it("#10.3 createLesson rejects attaching non-PDF or another teacher's PDF media (IDOR)", async () => {
    const teacherA = new mongoose.Types.ObjectId();
    const teacherB = new mongoose.Types.ObjectId();
    const courseId = new mongoose.Types.ObjectId();
    const chapterId = new mongoose.Types.ObjectId();
    const otherPdfId = new mongoose.Types.ObjectId();
    const audioId = new mongoose.Types.ObjectId();

    const setupCourseAndChapter = () => {
      vi.spyOn(CourseModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: courseId,
          createdBy: teacherA,
        }),
      } as never);
      vi.spyOn(CourseChapterModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: chapterId, courseId }),
      } as never);
      vi.spyOn(CourseLessonModel, "countDocuments").mockResolvedValueOnce(0);
    };

    // 1. Audio media disguised as course document -> 400 VALIDATION_ERROR
    setupCourseAndChapter();
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: audioId,
            status: "confirmed",
            type: "audio",
            mimeType: "audio/webm",
            uploadedBy: teacherA,
          },
        ]),
      }),
    } as never);
    await expect(
      createLesson(
        courseId.toString(),
        {
          chapterId: chapterId.toString(),
          title: "Bài 1",
          documents: [{ title: "Fake PDF", category: "slide", mediaId: audioId.toString() }],
          isFreePreview: false,
          requirePracticeSubmit: false,
          status: "published",
        },
        { id: teacherA.toString(), role: "teacher", teacherMode: "full" }
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "VALIDATION_ERROR" });

    // 2. Teacher B's PDF attached by Teacher A -> 403 FORBIDDEN
    setupCourseAndChapter();
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: otherPdfId,
            status: "confirmed",
            type: "document",
            mimeType: "application/pdf",
            uploadedBy: teacherB,
          },
        ]),
      }),
    } as never);
    await expect(
      createLesson(
        courseId.toString(),
        {
          chapterId: chapterId.toString(),
          title: "Bài 1",
          documents: [{ title: "Stolen PDF", category: "slide", mediaId: otherPdfId.toString() }],
          isFreePreview: false,
          requirePracticeSubmit: false,
          status: "published",
        },
        { id: teacherA.toString(), role: "teacher", teacherMode: "full" }
      )
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });
  });

  it("#10.4 GET /api/exams/:id locks speakingSupport/sampleAnswer for FREE student and blocks isPremium exam with 403 PREMIUM_REQUIRED", async () => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const sampleAudioId = new mongoose.Types.ObjectId();

    const makePracticeExam = (isPremium: boolean) => ({
      _id: examId,
      title: isPremium ? "PRO Speaking Exam" : "Free Speaking Exam",
      kind: "practice",
      scoringMode: "raw",
      status: "published",
      isPremium,
      durationMinutes: 15,
      contentRevision: 1,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "speaking",
          part: 1,
          title: "Part 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "speaking_part_1",
              instructions: "Answer",
              config: {
                sampleVisibility: "during_practice",
                sampleAnswer: "PRO ONLY SAMPLE",
              },
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Tell me about your hometown",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [],
                  speakingSupport: {
                    sampleAnswerText: "PRO SPEAKING SAMPLE",
                    sampleAnswerAudioMediaId: sampleAudioId,
                  },
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return { ...this };
      },
    });

    vi.spyOn(ClassModel, "find").mockReturnValue({
      select: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValue({
      select: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValue(null);
    vi.spyOn(MediaModel, "find").mockReturnValue({
      select: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValue("https://cdn.test/audio");

    // 1. Free student accessing non-premium practice exam -> allowed, but speakingSupport & sampleAnswer stripped
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(makePracticeExam(false)),
    } as never);
    const freeRes = await examService.getById(examId.toString(), studentId.toString(), "student", {
      accountTier: "free",
    });
    const freeGroup = freeRes.sections[0]?.questionGroups[0];
    expect(freeGroup?.config?.sampleAnswer).toBeUndefined();
    expect((freeGroup?.questions[0] as { speakingSupport?: unknown })?.speakingSupport).toBeUndefined();

    // 2. Free student accessing isPremium practice exam -> 403 PREMIUM_REQUIRED
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(makePracticeExam(true)),
    } as never);
    await expect(
      examService.getById(examId.toString(), studentId.toString(), "student", {
        accountTier: "free",
      })
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "PREMIUM_REQUIRED" });
  });

  it("#10.5 Teacher B (canGradePaidRequests=true) is blocked from paid request assigned to Teacher A", async () => {
    const teacherA = new mongoose.Types.ObjectId();
    const teacherB = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: teacherB,
          role: "teacher",
          teacherProfile: {
            mode: "grader",
            assignedClassIds: [],
            assignedStudentIds: [],
            canGradeWriting: true,
            canGradeSpeaking: true,
            canGradePaidRequests: true,
          },
        }),
      }),
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          skill: "writing",
          assignedTeacherId: teacherA,
        }),
      }),
    } as never);

    const canB = await canGradeAttempt(
      { _id: attemptId, studentId, examId: new mongoose.Types.ObjectId() },
      { id: teacherB.toString(), role: "teacher", teacherMode: "grader" },
      "writing"
    );
    expect(canB).toBe(false);

    const findSpy = vi.spyOn(TeacherGradingRequestModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    await getTeacherAttemptScope(teacherB.toString(), "grader");
    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        $or: expect.arrayContaining([
          { assignedTeacherId: null },
          { assignedTeacherId: { $exists: false } },
          { assignedTeacherId: teacherB },
        ]),
      })
    );
  });

  it("#10.7 Revoked course enrollment blocks PRO access on pro_included and pro_or_standalone courses", () => {
    const proActor = {
      id: new mongoose.Types.ObjectId().toString(),
      role: "student",
      accountTier: "premium" as const,
      proExpiresAt: new Date(Date.now() + 86_400_000),
    };

    expect(
      hasStudentCourseAccess(
        { accessModel: "pro_included" },
        { status: "revoked", source: "pro", expiresAt: null },
        proActor
      )
    ).toBe(false);

    expect(
      hasStudentCourseAccess(
        { accessModel: "pro_or_standalone" },
        { status: "revoked", source: "admin", expiresAt: null },
        proActor
      )
    ).toBe(false);
  });

  it("#10.8 (part 2) getAttemptLesson skips presigning preVocabulary and postVocabulary media when steps are locked for FREE user", async () => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const preImgId = new mongoose.Types.ObjectId();
    const postImgId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId,
        examKind: "practice",
        practiceMode: "free",
        status: "submitted",
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: examId,
        title: "Listening Lesson",
        kind: "practice",
        status: "published",
        durationMinutes: 20,
        sections: [{ _id: new mongoose.Types.ObjectId(), skill: "listening", part: 1, mediaIds: [], questionGroups: [] }],
        lessonContent: {
          preVocabulary: {
            introImageMediaId: preImgId,
            cards: [{ _id: new mongoose.Types.ObjectId(), word: "resilient", meaning: "kiên cường", imageMediaId: preImgId }],
          },
          postVocabulary: {
            imageMatching: {
              showWordBank: true,
              items: [{ _id: new mongoose.Types.ObjectId(), imageMediaId: postImgId, acceptedAnswers: ["resilient"] }],
            },
          },
        },
        toObject() {
          return { ...this };
        },
      }),
    } as never);
    const mediaFindSpy = vi.spyOn(MediaModel, "find").mockReturnValue({
      select: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(LessonProgressModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    const res = await getAttemptLesson(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });

    expect(res.steps).not.toContain("pre_vocabulary");
    expect(res.steps).not.toContain("post_vocabulary");
    // Neither preImgId nor postImgId should be passed to MediaModel.find / presign
    expect(mediaFindSpy).not.toHaveBeenCalled();
  });

  it("#10.10 updateLessonProgress ignores body.videoCompleted/markCompleted when hasVideo && durationSec > 0 and threshold not reached", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const l1Id = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "video-threshold",
        accessModel: "standalone",
        unlockMode: "sequential",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: chId, courseId, order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: l1Id,
            courseId,
            chapterId: chId,
            order: 0,
            isFreePreview: false,
            video: {
              provider: "youtube",
              sourceUrl: "https://youtu.be/abc12345678",
              videoId: "abc12345678",
              durationSec: 100,
              completionThresholdPct: 80,
            },
            requirePracticeSubmit: false,
            status: "published",
          },
        ]),
      }),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    const progressUpsertSpy = vi
      .spyOn(CourseLessonProgressModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        watchedSec: 0,
        maxWatchedSec: 0,
        videoCompleted: false,
        practiceSubmitted: false,
        completedAt: null,
      } as never);
    vi.spyOn(CourseLessonProgressModel, "countDocuments").mockResolvedValueOnce(0);
    vi.spyOn(CourseEnrollmentModel, "findOneAndUpdate").mockResolvedValueOnce({
      completedLessonsCount: 0,
      progressPct: 0,
    } as never);

    await updateLessonProgress(
      "video-threshold",
      l1Id.toString(),
      { watchedSec: 0, videoCompleted: true, markCompleted: true },
      { id: studentId.toString(), role: "student", accountTier: "free" }
    );

    const updatePayload = progressUpsertSpy.mock.calls[0]?.[1] as {
      $set?: Record<string, unknown>;
      $setOnInsert?: Record<string, unknown>;
    };
    expect(updatePayload.$set?.videoCompleted).toBeUndefined();
    expect(updatePayload.$set?.completedAt).toBeUndefined();
    expect(updatePayload.$setOnInsert?.videoCompleted).toBe(false);
    expect(updatePayload.$setOnInsert?.completedAt).toBeNull();
  });

  it("#10.1 & #10.6 speaking.routes blocks GradingClaim conflict (409) & foreign classId on POST attemptId, and uses $and filter on GET /me", async () => {
    invalidateAuthUserCache();
    const app = express();
    app.use(express.json());
    app.use("/api/speaking-evaluations", speakingRoutes);
    app.use(errorHandler);
    let server!: Server;
    let baseUrl = "";
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    try {
      const teacherA = new mongoose.Types.ObjectId();
      const teacherB = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const attemptId = new mongoose.Types.ObjectId();
      const visibleAttemptId = new mongoose.Types.ObjectId();
      const hiddenPlacementAttemptId = new mongoose.Types.ObjectId();
      const sessionId = `sess-${teacherA.toString()}`;
      const teacherUser = {
        _id: teacherA,
        email: "teacher-a@test.com",
        role: "teacher",
        status: "active",
        tokenVersion: 0,
        activeSessionId: sessionId,
      } as unknown as IUser;

      vi.spyOn(UserModel, "findById").mockReturnValue({
        select: vi.fn().mockResolvedValue(teacherUser),
      } as never);
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          _id: attemptId,
          studentId,
          status: "submitted",
          examKind: "mock",
          examId: { _id: new mongoose.Types.ObjectId(), createdBy: teacherA, kind: "mock" },
          assignmentId: null,
        }),
      } as never);
      // Active claim held by Teacher B -> 409 GRADING_CLAIMED_BY_OTHER
      vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            teacherId: teacherB,
            teacherName: "Cô B",
          }),
        }),
      } as never);

      const teacherToken = signAccessToken(teacherUser, sessionId);
      const claimRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${teacherToken}`,
        },
        body: JSON.stringify({
          attemptId: attemptId.toString(),
          overallBand: 7.0,
        }),
      });
      expect(claimRes.status).toBe(409);
      const claimBody = (await claimRes.json()) as { error: { code: string } };
      expect(claimBody.error.code).toBe("GRADING_CLAIMED_BY_OTHER");

      // GET /me with visible attemptId AND another hidden placement attempt -> uses $and filter (no key overwrite)
      invalidateAuthUserCache();
      const studentSess = `sess-${studentId.toString()}`;
      const studentUser = {
        _id: studentId,
        email: "student-me@test.com",
        role: "student",
        status: "active",
        tokenVersion: 0,
        activeSessionId: studentSess,
      } as unknown as IUser;
      vi.spyOn(UserModel, "findById").mockReturnValue({
        select: vi.fn().mockResolvedValue(studentUser),
      } as never);
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      } as never);
      vi.spyOn(PlacementResultModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([{ attemptId: hiddenPlacementAttemptId }]),
        }),
      } as never);
      vi.spyOn(PlacementInvitationModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      } as never);

      const evalFindSpy = vi.spyOn(SpeakingEvaluationModel, "find").mockReturnValue({
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
        select: vi.fn().mockReturnValue({
          sort: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as never);
      vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(0);

      const studentToken = signAccessToken(studentUser, studentSess);
      const meRes = await fetch(
        `${baseUrl}/api/speaking-evaluations/me?attemptId=${visibleAttemptId.toString()}`,
        { headers: { Authorization: `Bearer ${studentToken}` } }
      );
      expect(meRes.status).toBe(200);
      const firstFilter = evalFindSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(firstFilter.$and).toEqual([
        { attemptId: visibleAttemptId.toString() },
        { attemptId: { $nin: [hiddenPlacementAttemptId] } },
      ]);
    } finally {
      invalidateAuthUserCache();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
