import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IExam } from "../exams/exam.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { AttemptModel } from "./attempt.model.js";
import {
  buildCandidateExam,
  collectExamMediaIds,
  stripGroupConfig,
} from "./attempt-candidate.builder.js";
import {
  getAttemptExam,
  getAttemptForRecovery,
} from "./attempt-lifecycle.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeWritingExam(options: {
  kind: "practice" | "mock";
  sampleVisibility?: "after_submit" | "during_practice" | "hidden";
  sampleImgId?: string;
  sampleDocImgId?: string;
  collocationId?: mongoose.Types.ObjectId;
}): IExam {
  const sampleImgId = options.sampleImgId ?? new mongoose.Types.ObjectId().toString();
  const sampleDocImgId =
    options.sampleDocImgId ?? new mongoose.Types.ObjectId().toString();
  const collocationId = options.collocationId ?? new mongoose.Types.ObjectId();

  return {
    _id: new mongoose.Types.ObjectId(),
    title: `Writing ${options.kind}`,
    kind: options.kind,
    scoringMode: options.kind === "practice" ? "raw" : "band",
    durationMinutes: 60,
    contentRevision: 3,
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    writingDiscipline: {
      blockClipboard: true,
      timeLimitMinutes: 40,
    },
    lessonContent: {
      writingSupport: {
        collocations: [
          {
            _id: collocationId,
            phrase: "dramatic surge",
            meaningVi: "tăng vọt mạnh",
            example: "There was a dramatic surge in sales.",
            topic: "Environment",
          },
        ],
        outlineTips: {
          task1: ["Nêu đối tượng, đơn vị, mốc thời gian"],
          task2: ["Chọn rõ lập trường ngay mở bài"],
        },
      },
    },
    sections: [
      {
        _id: new mongoose.Types.ObjectId(),
        skill: "writing",
        part: 1,
        title: "Task 1",
        mediaIds: [],
        questionGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "writing_task_1",
            instructions: "Write at least 150 words.",
            config: {
              writingTaskType: "dynamic",
              minWords: 150,
              sampleAnswer: "SECRET_SAMPLE_TEXT",
              sampleAnswerDoc: {
                type: "doc",
                content: [{ type: "image", attrs: { mediaId: sampleDocImgId } }],
              },
              sampleAnswerImageMediaId: sampleImgId,
              ...(options.sampleVisibility
                ? { sampleVisibility: options.sampleVisibility }
                : {}),
            },
            questions: [
              {
                _id: new mongoose.Types.ObjectId(),
                questionNumber: 1,
                prompt: "The chart below shows...",
                acceptedAnswers: [],
                points: 1,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ],
  } as unknown as IExam;
}

describe("stripGroupConfig sampleVisibility matrix", () => {
  const sampleImgId = new mongoose.Types.ObjectId().toString();
  const baseConfig = {
    minWords: 150,
    sampleAnswer: "SECRET_SAMPLE",
    sampleAnswerDoc: { type: "doc", content: [] },
    sampleAnswerImageMediaId: sampleImgId,
  };

  it("always strips sample fields when sampleVisibility is hidden, even post-submit", () => {
    const config = { ...baseConfig, sampleVisibility: "hidden" };

    for (const examKind of ["practice", "mock"] as const) {
      for (const includePostSubmit of [false, true]) {
        const stripped = stripGroupConfig(config, includePostSubmit, { examKind });
        expect(stripped.sampleAnswer).toBeUndefined();
        expect(stripped.sampleAnswerDoc).toBeUndefined();
        expect(stripped.sampleAnswerImageMediaId).toBeUndefined();
      }
    }
  });

  it("reveals sample fields during live practice ONLY when sampleVisibility is during_practice and examKind is practice", () => {
    const config = { ...baseConfig, sampleVisibility: "during_practice" };

    const livePractice = stripGroupConfig(config, false, { examKind: "practice" });
    expect(livePractice.sampleAnswer).toBe("SECRET_SAMPLE");
    expect(livePractice.sampleAnswerDoc).toEqual({ type: "doc", content: [] });
    expect(livePractice.sampleAnswerImageMediaId).toBe(sampleImgId);
    expect(livePractice.sampleVisibility).toBe("during_practice");

    const liveMock = stripGroupConfig(config, false, { examKind: "mock" });
    expect(liveMock.sampleAnswer).toBeUndefined();
    expect(liveMock.sampleAnswerDoc).toBeUndefined();
    expect(liveMock.sampleAnswerImageMediaId).toBeUndefined();

    const postMock = stripGroupConfig(config, true, { examKind: "mock" });
    expect(postMock.sampleAnswer).toBe("SECRET_SAMPLE");
  });

  it("keeps after_submit (default) stripped during live attempt and visible post-submit", () => {
    const config = { ...baseConfig, sampleVisibility: "after_submit" };

    const livePractice = stripGroupConfig(config, false, { examKind: "practice" });
    expect(livePractice.sampleAnswer).toBeUndefined();
    expect(livePractice.sampleAnswerDoc).toBeUndefined();
    expect(livePractice.sampleAnswerImageMediaId).toBeUndefined();

    const postPractice = stripGroupConfig(config, true, { examKind: "practice" });
    expect(postPractice.sampleAnswer).toBe("SECRET_SAMPLE");
    expect(postPractice.sampleAnswerDoc).toEqual({ type: "doc", content: [] });
    expect(postPractice.sampleAnswerImageMediaId).toBe(sampleImgId);
  });
});

describe("collectExamMediaIds & buildCandidateExam sample media + writingSupport/Discipline", () => {
  it("presigns sampleAnswerImageMediaId and sampleAnswerDoc media during live practice when sampleVisibility=during_practice", () => {
    const sampleImgId = new mongoose.Types.ObjectId().toString();
    const sampleDocImgId = new mongoose.Types.ObjectId().toString();
    const exam = makeWritingExam({
      kind: "practice",
      sampleVisibility: "during_practice",
      sampleImgId,
      sampleDocImgId,
    });

    const liveIds = collectExamMediaIds(exam, { includePostSubmitContent: false });
    expect(liveIds).toContain(sampleImgId);
    expect(liveIds).toContain(sampleDocImgId);

    const urlMap = new Map<string, string>([
      [sampleImgId, "https://cdn.example.com/sample-chart.png"],
      [sampleDocImgId, "https://cdn.example.com/sample-doc-img.png"],
    ]);
    const candidate = buildCandidateExam(exam, urlMap, {
      includePostSubmitContent: false,
    });

    expect(candidate.richMedia?.[sampleImgId]).toBe(
      "https://cdn.example.com/sample-chart.png"
    );
    expect(candidate.richMedia?.[sampleDocImgId]).toBe(
      "https://cdn.example.com/sample-doc-img.png"
    );
    const groupConfig = candidate.sections[0]?.questionGroups[0]?.config;
    expect(groupConfig?.sampleAnswerImageMediaId).toBe(sampleImgId);
    expect(groupConfig?.sampleAnswerImageUrl).toBe(
      "https://cdn.example.com/sample-chart.png"
    );
  });

  it("never leaks SECRET_SAMPLE or sample media in mock live attempt or when sampleVisibility=hidden", () => {
    const sampleImgId = new mongoose.Types.ObjectId().toString();
    const sampleDocImgId = new mongoose.Types.ObjectId().toString();

    const mockExam = makeWritingExam({
      kind: "mock",
      sampleVisibility: "during_practice",
      sampleImgId,
      sampleDocImgId,
    });
    expect(collectExamMediaIds(mockExam)).not.toContain(sampleImgId);
    expect(collectExamMediaIds(mockExam)).not.toContain(sampleDocImgId);

    const mockCandidate = buildCandidateExam(
      mockExam,
      new Map([[sampleImgId, "https://cdn.example.com/secret.png"]])
    );
    const mockJson = JSON.stringify(mockCandidate);
    expect(mockJson).not.toContain("SECRET_SAMPLE");
    expect(mockJson).not.toContain(sampleImgId);

    const hiddenPractice = makeWritingExam({
      kind: "practice",
      sampleVisibility: "hidden",
      sampleImgId,
      sampleDocImgId,
    });
    expect(
      collectExamMediaIds(hiddenPractice, { includePostSubmitContent: true })
    ).not.toContain(sampleImgId);
    const hiddenPost = buildCandidateExam(
      hiddenPractice,
      new Map([[sampleImgId, "https://cdn.example.com/secret.png"]]),
      { includePostSubmitContent: true }
    );
    expect(JSON.stringify(hiddenPost)).not.toContain("SECRET_SAMPLE");
    expect(JSON.stringify(hiddenPost)).not.toContain(sampleImgId);
  });

  it("attaches writingDiscipline and serialized writingSupport on practice exams, and omits both on mock", () => {
    const colId = new mongoose.Types.ObjectId();
    const practiceExam = makeWritingExam({ kind: "practice", collocationId: colId });
    const practiceCandidate = buildCandidateExam(practiceExam, new Map());

    expect(practiceCandidate.writingDiscipline).toEqual({
      blockClipboard: true,
      timeLimitMinutes: 40,
    });
    expect(practiceCandidate.writingSupport).toEqual({
      collocations: [
        {
          id: colId.toString(),
          _id: colId.toString(),
          phrase: "dramatic surge",
          meaningVi: "tăng vọt mạnh",
          example: "There was a dramatic surge in sales.",
          topic: "Environment",
        },
      ],
      outlineTips: {
        task1: ["Nêu đối tượng, đơn vị, mốc thời gian"],
        task2: ["Chọn rõ lập trường ngay mở bài"],
      },
    });

    const mockExam = makeWritingExam({ kind: "mock", collocationId: colId });
    const mockCandidate = buildCandidateExam(mockExam, new Map());
    expect(mockCandidate.writingDiscipline).toBeUndefined();
    expect("writingDiscipline" in mockCandidate).toBe(false);
    expect(mockCandidate.writingSupport).toBeUndefined();
    expect("writingSupport" in mockCandidate).toBe(false);
  });
});

describe("F5 recovery and exam sync include writingOutlines for practice attempts", () => {
  it("returns serialized writingOutlines in getAttemptForRecovery and getAttemptExam for practice", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const qId = new mongoose.Types.ObjectId();
    const updatedAt = new Date("2026-12-02T10:00:00Z");
    const practiceExam = makeWritingExam({ kind: "practice" });

    const attemptDoc = {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: practiceExam._id,
      examKind: "practice",
      status: "in_progress",
      startedAt: new Date("2026-12-02T09:50:00Z"),
      expiresAt: new Date(Date.now() + 600_000),
      answers: [],
      questionOrder: [],
      writingOutlines: [
        {
          questionId: qId,
          task: 2,
          task2: {
            position: "Partially agree",
            organisation: "counter_argument",
            paragraphs: [{ point: "Cost", explanation: "High upfront cost" }],
          },
          updatedAt,
        },
      ],
    };

    vi.spyOn(AttemptModel, "findById").mockResolvedValue(attemptDoc as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(practiceExam),
    } as never);

    const recovery = await getAttemptForRecovery(attemptId, studentId);
    expect(recovery.writingOutlines).toEqual([
      {
        questionId: qId.toString(),
        task: 2,
        task2: {
          position: "Partially agree",
          organisation: "counter_argument",
          paragraphs: [{ point: "Cost", explanation: "High upfront cost" }],
        },
        updatedAt,
      },
    ]);

    const examSync = await getAttemptExam(attemptId, studentId);
    expect(examSync.writingOutlines).toEqual(recovery.writingOutlines);
  });

  it("omits writingOutlines on mock recovery", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const mockExam = makeWritingExam({ kind: "mock" });

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: mockExam._id,
      examKind: "mock",
      status: "in_progress",
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      answers: [],
      questionOrder: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockExam),
    } as never);

    const recovery = await getAttemptForRecovery(attemptId, studentId);
    expect(recovery.writingOutlines).toBeUndefined();
    expect("writingOutlines" in recovery).toBe(false);
  });
});
