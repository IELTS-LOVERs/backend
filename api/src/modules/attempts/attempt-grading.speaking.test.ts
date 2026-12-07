import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOpenEndedSkill } from "../../common/utils/exam-points.util.js";
import { calculateOverallBand } from "../../common/utils/ielts-calculator.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { MediaModel } from "../media/media.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { UserModel } from "../users/user.model.js";
import { buildCandidateExam, collectExamMediaIds } from "./attempt-candidate.builder.js";
import { buildResultDetails, collectExamQuestionBuckets, serializeScores } from "./attempt-grading.js";
import { finalizeAttempt, startAttempt } from "./attempt-lifecycle.service.js";
import { getAttemptResult, getMyAttempts, listSubmissions } from "./attempt-reporting.service.js";
import { AttemptModel } from "./attempt.model.js";

beforeEach(() => {
  vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("calculateOverallBand with Speaking", () => {
  it("averages all 4 skills when speaking is included", () => {
    // (7.0 + 7.5 + 6.5 + 7.0) / 4 = 7.0
    expect(
      calculateOverallBand({
        listening: 7.0,
        reading: 7.5,
        writing: 6.5,
        speaking: 7.0,
      })
    ).toBe(7.0);

    // (7.0 + 6.5 + 6.0 + 6.0) / 4 = 6.375 -> 6.5
    expect(
      calculateOverallBand({
        listening: 7.0,
        reading: 6.5,
        writing: 6.0,
        speaking: 6.0,
      })
    ).toBe(6.5);
  });
});

describe("buildCandidateExam speakingSupport & config whitelist", () => {
  const introAudioId = new mongoose.Types.ObjectId();
  const sampleAudioId = new mongoose.Types.ObjectId();
  const qId = new mongoose.Types.ObjectId();

  function makeSpeakingExam(kind: "practice" | "mock"): IExam {
    return {
      _id: new mongoose.Types.ObjectId(),
      title: `Speaking ${kind}`,
      kind,
      scoringMode: kind === "practice" ? "raw" : "band",
      durationMinutes: 15,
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
                answerTimeSeconds: 30,
                introAudioMediaId: introAudioId.toString(),
              },
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Do you like music?",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [],
                  speakingSupport: {
                    sampleAnswerText: "Yes, I enjoy listening to music daily.",
                    sampleAnswerAudioMediaId: sampleAudioId,
                    builder: { directAnswer: "Yes, I do." },
                    suggestedVocabulary: ["unwind"],
                  },
                },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;
  }

  it("exposes answerTimeSeconds, introAudioMediaId and speakingSupport on practice, but hides speakingSupport on mock", () => {
    const urlMap = new Map<string, string>([
      [introAudioId.toString(), "https://cdn.local/intro.mp3"],
      [sampleAudioId.toString(), "https://cdn.local/sample.mp3"],
    ]);

    const practiceExam = makeSpeakingExam("practice");
    const practiceMediaIds = collectExamMediaIds(practiceExam);
    expect(practiceMediaIds).toContain(introAudioId.toString());
    expect(practiceMediaIds).toContain(sampleAudioId.toString());

    const practiceCandidate = buildCandidateExam(practiceExam, urlMap);
    const pGroup = practiceCandidate.sections[0].questionGroups[0];
    expect(pGroup.config.answerTimeSeconds).toBe(30);
    expect(pGroup.config.introAudioMediaId).toBe(introAudioId.toString());
    expect(pGroup.config.introAudioUrl).toBe("https://cdn.local/intro.mp3");
    expect(pGroup.questions[0].speakingSupport).toMatchObject({
      sampleAnswerText: "Yes, I enjoy listening to music daily.",
      sampleAnswerAudioMediaId: sampleAudioId.toString(),
      sampleAnswerAudioUrl: "https://cdn.local/sample.mp3",
      builder: { directAnswer: "Yes, I do." },
      suggestedVocabulary: ["unwind"],
    });

    const mockExam = makeSpeakingExam("mock");
    const mockMediaIds = collectExamMediaIds(mockExam);
    expect(mockMediaIds).toContain(introAudioId.toString());
    expect(mockMediaIds).not.toContain(sampleAudioId.toString());

    const mockCandidate = buildCandidateExam(mockExam, urlMap);
    const mGroup = mockCandidate.sections[0].questionGroups[0];
    expect(mGroup.config.answerTimeSeconds).toBe(30);
    expect(mGroup.questions[0].speakingSupport).toBeUndefined();
  });
});

describe("isOpenEndedSkill & Attempt Speaking pipeline", () => {
  it("recognizes both writing and speaking as open-ended skills", () => {
    expect(isOpenEndedSkill("writing")).toBe(true);
    expect(isOpenEndedSkill("speaking")).toBe(true);
    expect(isOpenEndedSkill("listening")).toBe(false);
    expect(isOpenEndedSkill("reading")).toBe(false);
  });

  it("buildResultDetails & collectExamQuestionBuckets exclude Speaking from objective counts and flag hasSpeaking", () => {
    const readingQ = new mongoose.Types.ObjectId();
    const speakingQ = new mongoose.Types.ObjectId();
    const examObj = {
      _id: new mongoose.Types.ObjectId(),
      title: "L/R/S Mock",
      sections: [
        {
          skill: "reading" as const,
          part: 1,
          title: "Passage 1",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer" as const,
              instructions: "",
              config: {},
              questions: [
                {
                  _id: readingQ,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["london"],
                  points: 1,
                },
              ],
            },
          ],
        },
        {
          skill: "speaking" as const,
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "speaking_part_1" as const,
              instructions: "",
              config: {},
              questions: [
                {
                  _id: speakingQ,
                  questionNumber: 1,
                  prompt: "Describe your town.",
                  acceptedAnswers: [],
                  points: 1,
                },
              ],
            },
          ],
        },
      ],
    };

    const buckets = collectExamQuestionBuckets(examObj as never);
    expect(buckets.hasSpeaking).toBe(true);
    expect(buckets.hasReading).toBe(true);
    expect(buckets.hasWriting).toBe(false);

    const snap = buildResultDetails(examObj as never, [
      { questionId: readingQ, value: "london" },
      { questionId: speakingQ, value: new mongoose.Types.ObjectId().toString() },
    ]);
    expect(snap.questionCount).toBe(1);
    expect(snap.totalPoints).toBe(1);
    expect(snap.details).toHaveLength(2);
    const spDetail = snap.details.find((d) => d.skill === "speaking");
    expect(spDetail?.isCorrect).toBe(false);
  });

  it("serializeScores includes speakingBand", () => {
    expect(serializeScores({ speakingBand: 7.5 })).toMatchObject({
      speakingBand: 7.5,
    });
  });

  it("startAttempt excludes speaking questions from objective questionCount and totalPoints", async () => {
    const examId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const readingQ = new mongoose.Types.ObjectId();
    const speakingQ = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: examId,
      title: "Practice L+S",
      kind: "practice",
      scoringMode: "raw",
      status: "published",
      durationMinutes: 30,
      contentRevision: 1,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "R1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [{ _id: readingQ, questionNumber: 1, prompt: "R", points: 1, mediaIds: [] }],
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "speaking",
          part: 1,
          title: "S1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "speaking_part_1",
              instructions: "",
              config: {},
              questions: [{ _id: speakingQ, questionNumber: 1, prompt: "S", points: 1, mediaIds: [] }],
            },
          ],
        },
      ],
    };

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce(examDoc as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce(examDoc),
      } as never);
    vi.spyOn(MediaModel, "find").mockResolvedValue([] as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValue(null);
    const createSpy = vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId,
      studentId,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 1800_000),
      status: "in_progress",
      questionCount: 1,
      totalPoints: 1,
    } as never);

    await startAttempt(studentId.toString(), examId.toString());

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        skills: ["reading", "speaking"],
        questionCount: 1,
        totalPoints: 1,
      })
    );
  });

  it("finalizeAttempt on L/R/S mock exam does NOT set overallBand until Speaking is graded", async () => {
    const examId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const readingQ = new mongoose.Types.ObjectId();
    const speakingQ = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: examId,
      title: "R+S Mock",
      kind: "mock",
      scoringMode: "band",
      durationMinutes: 60,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "R1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: readingQ,
                  questionNumber: 1,
                  prompt: "R",
                  acceptedAnswers: ["ans"],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "speaking",
          part: 1,
          title: "S1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "speaking_part_1",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: speakingQ,
                  questionNumber: 1,
                  prompt: "S",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const attempt = {
      _id: attemptId,
      examId,
      studentId,
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [{ questionId: readingQ, value: "ans", savedAt: new Date() }],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(examDoc),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce(attempt as never)
      .mockImplementationOnce((_filter: unknown, update: unknown) => {
        const set = (update as { $set: Record<string, unknown> }).$set;
        return Promise.resolve({
          _id: attemptId,
          status: "submitted",
          scores: set.scores,
          resultDetails: set.resultDetails,
          questionCount: set.questionCount,
          totalPoints: set.totalPoints,
        }) as never;
      });
    vi.spyOn(ExamModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

    const submitted = await finalizeAttempt(attempt as never, new Date());

    expect(submitted.scores.readingBand).toBeDefined();
    expect(submitted.scores.overallBand).toBeUndefined();
  });

  it("getAttemptResult attaches speakingEvaluation when showScore=true and masks it + speakingBand when showScore=false", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const evalId = new mongoose.Types.ObjectId();

    const makeAttempt = (showScoreAfterSubmit: boolean) => ({
      _id: attemptId,
      studentId: { _id: studentId, fullName: "Student A", email: "a@test.com" },
      examId: { _id: examId, title: "Speaking Mock" },
      assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit },
      status: "submitted",
      examKind: "mock",
      skills: ["speaking"],
      scores: { speakingBand: 7.0, overallBand: 7.0 },
      questionCount: 0,
      totalPoints: 0,
      resultDetails: [
        {
          questionId: new mongoose.Types.ObjectId(),
          questionNumber: 1,
          groupType: "speaking_part_1",
          skill: "speaking",
          studentAnswer: new mongoose.Types.ObjectId().toString(),
          acceptedAnswers: [],
          isCorrect: false,
          explanation: null,
          prompt: "Tell me about music.",
        },
      ],
    });

    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
    vi.spyOn(WritingRevisionModel, "exists").mockResolvedValue(null);

    // Case 1: showScore = true
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(makeAttempt(true)),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          title: "Speaking Mock",
          kind: "mock",
          durationMinutes: 15,
          sections: [
            {
              skill: "speaking",
              part: 1,
              title: "Part 1",
              questionGroups: [{ questions: [{ _id: new mongoose.Types.ObjectId() }] }],
            },
          ],
        }),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: evalId,
        studentId,
        teacherId: new mongoose.Types.ObjectId(),
        attemptId,
        source: "attempt",
        evaluatedAt: new Date(),
        overallBand: 7.0,
        criteria: { fc: 7, lr: 7, gra: 7, p: 7 },
        notes: "Good fluency",
      }),
    } as never);

    const visibleRes = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(visibleRes.scores.speakingBand).toBe(7.0);
    expect((visibleRes as { speakingEvaluation?: { overallBand: number } }).speakingEvaluation?.overallBand).toBe(7.0);
    expect(visibleRes.sectionBreakdown).toBeUndefined();

    // Case 2: showScore = false
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(makeAttempt(false)),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          title: "Speaking Mock",
          kind: "mock",
          durationMinutes: 15,
          sections: [],
        }),
      }),
    } as never);

    const hiddenRes = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(hiddenRes.showScore).toBe(false);
    expect(hiddenRes.scores.speakingBand).toBeUndefined();
    expect((hiddenRes as { speakingEvaluation?: unknown }).speakingEvaluation).toBeNull();
  });

  it("listSubmissions supports gradingStatus='pending_speaking' and checks SpeakingEvaluationModel in 'graded'", async () => {
    const capturedPipelines: Array<Array<Record<string, unknown>>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementation((pipeline: unknown) => {
      capturedPipelines.push(pipeline as Array<Record<string, unknown>>);
      return Promise.resolve([{ metadata: [{ total: 0 }], items: [] }]) as never;
    });

    await listSubmissions(
      { id: "admin-1", role: "admin" },
      { page: 1, limit: 20, gradingStatus: "pending_speaking" }
    );
    expect(JSON.stringify(capturedPipelines[0])).toContain(
      SpeakingEvaluationModel.collection.name
    );
    expect(JSON.stringify(capturedPipelines[0][0])).toContain("speaking");

    await listSubmissions(
      { id: "admin-1", role: "admin" },
      { page: 1, limit: 20, gradingStatus: "graded" }
    );
    expect(JSON.stringify(capturedPipelines[1])).toContain(
      SpeakingEvaluationModel.collection.name
    );
  });

  it("getMyAttempts masks speakingBand in raw/practice mode and preserves it in band/mock mode", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const practiceAttemptId = new mongoose.Types.ObjectId();
    const mockAttemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValueOnce([
        {
          _id: practiceAttemptId,
          examId: { _id: examId, title: "Practice S", durationMinutes: 15, kind: "practice", sections: [{ skill: "speaking" }] },
          assignmentId: null,
          startedAt: new Date(),
          expiresAt: new Date(),
          submittedAt: new Date(),
          status: "submitted",
          examKind: "practice",
          scoringMode: "raw",
          scores: { speakingBand: 7.0, overallBand: 7.0 },
          suspicious: false,
          totalPoints: 0,
        },
        {
          _id: mockAttemptId,
          examId: { _id: examId, title: "Mock S", durationMinutes: 15, kind: "mock", sections: [{ skill: "speaking" }] },
          assignmentId: null,
          startedAt: new Date(),
          expiresAt: new Date(),
          submittedAt: new Date(),
          status: "submitted",
          examKind: "mock",
          scoringMode: "band",
          scores: { speakingBand: 7.5, overallBand: 7.5 },
          suspicious: false,
          totalPoints: 0,
        },
      ]),
    } as never);

    const res = await getMyAttempts(studentId.toString(), { page: 1, limit: 10 });
    expect(res.items[0].scores.speakingBand).toBeUndefined();
    expect(res.items[0].scores.overallBand).toBeUndefined();
    expect(res.items[1].scores.speakingBand).toBe(7.5);
    expect(res.items[1].scores.overallBand).toBe(7.5);
  });
});
