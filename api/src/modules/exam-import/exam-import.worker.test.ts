import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import * as aiJsonModule from "../ai-gateway/ai-json.js";
import { AiJobModel, type IAiJob } from "../ai-gateway/ai-job.model.js";
import { AiJobWorker } from "../ai-gateway/ai-job.worker.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AiUsageLogModel } from "../ai-gateway/ai-usage-log.model.js";
import { AiProviderError, type OpenRouterClient } from "../ai-gateway/openrouter.client.js";
import { CreateExamSchema, RichDocSchema } from "../exams/exam.validation.js";
import { ExamImportJobModel } from "./exam-import-job.model.js";
import {
  expandAnswerVariants,
  inferMaxWordsFromText,
  postprocessExamImportDraft,
} from "./exam-import.postprocess.js";
import {
  buildExplanationRichDoc,
  htmlToRichDoc,
  plainTextToRichDoc,
} from "./exam-import.richdoc.js";
import {
  handleExamImportJob,
  registerExamImportHandler,
} from "./exam-import.worker.js";

describe("exam-import.richdoc", () => {
  it("converts HTML with <table> into valid RichDoc passing RichDocSchema and clamps oversized tables", () => {
    const html = `
      <h2>Passage Title</h2>
      <p>Paragraph with <strong>bold</strong> and <em>italic</em>.</p>
      <table>
        <thead><tr><th>Col 1</th><th>Col 2</th></tr></thead>
        <tbody><tr><td>Cell A</td><td>Cell B</td></tr></tbody>
      </table>
    `;
    const { doc, plainText } = htmlToRichDoc(html);
    expect(RichDocSchema.safeParse(doc).success).toBe(true);
    expect(plainText).toContain("Passage Title");
    expect(plainText).toContain("Cell A");
    expect(plainText).toContain("Cell A | Cell B");
    const content = (doc.content as Array<{ type: string; content?: Array<{ text?: string }> }>) ?? [];
    expect(
      content.some(
        (n) =>
          n.type === "paragraph" &&
          (n.content ?? []).some((c) => c.text?.includes("Cell A | Cell B"))
      )
    ).toBe(true);

    // Table > 30 rows x 12 cols gets clamped so RichDocSchema still validates
    const bigRows = Array.from({ length: 35 }, (_, r) => {
      const cells = Array.from({ length: 15 }, (_, c) => `<td>R${r}C${c}</td>`).join("");
      return `<tr>${cells}</tr>`;
    }).join("");
    const bigRes = htmlToRichDoc(`<table>${bigRows}</table>`);
    expect(RichDocSchema.safeParse(bigRes.doc).success).toBe(true);
    expect(bigRes.truncatedTable).toBe(true);
  });

  it("builds explanationDoc as bulletList while stripping redundant prefixes", () => {
    const raw =
      "1. FALSE Giải thích: Đoạn văn nêu rõ nhiệt độ giảm. Trích dẫn: 'temperatures fell by 2°C'. Từ vựng: plummet = giảm mạnh.";
    const { explanation, explanationDoc } = buildExplanationRichDoc(raw);

    expect(explanation).not.toMatch(/^1\.\s*FALSE\s*Giải thích:/i);
    expect(explanation).toContain("Đoạn văn nêu rõ nhiệt độ giảm");
    expect(explanation).toContain("\n");
    expect(RichDocSchema.safeParse(explanationDoc).success).toBe(true);
    const topNodes = (explanationDoc.content as Array<{ type: string }>) ?? [];
    expect(topNodes[0]?.type).toBe("bulletList");
  });

  it("builds valid plainTextToRichDoc", () => {
    const doc = plainTextToRichDoc("First paragraph.\n\n- Item A\n- Item B");
    expect(RichDocSchema.safeParse(doc).success).toBe(true);
  });
});

describe("exam-import.postprocess", () => {
  it("infers maxWords from wordLimitText regex", () => {
    expect(inferMaxWordsFromText("ONE WORD ONLY")).toBe(1);
    expect(inferMaxWordsFromText("NO MORE THAN TWO WORDS AND/OR A NUMBER")).toBe(2);
    expect(inferMaxWordsFromText("NO MORE THAN THREE WORDS")).toBe(3);
    expect(inferMaxWordsFromText("NO MORE THAN 2 WORDS")).toBe(2);
    expect(inferMaxWordsFromText("Choose the correct letter")).toBeUndefined();
  });

  it("expands parenthetical and slash answer variants cleanly", () => {
    expect(expandAnswerVariants(["(the) museum"])).toEqual(["the museum", "museum"]);
    expect(expandAnswerVariants(["colour / color"])).toEqual(["colour", "color"]);
    expect(expandAnswerVariants(["a/an apple"])).toEqual(["a apple", "an apple"]);
  });

  it("normalizes numbering, emits deterministic warnings, and validates against CreateExamSchema", () => {
    const result = postprocessExamImportDraft({
      aiStructure: {
        title: "Cambridge 18 Test 1",
        kind: "practice",
        durationMinutes: 60,
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Part 1",
            passageText: "Audio transcript",
            questionGroups: [
              {
                groupType: "note_completion",
                instructions: "Complete the notes below.",
                config: {
                  wordLimitText: "NO MORE THAN TWO WORDS AND/OR A NUMBER",
                  template: "Visit the [10] near [11].",
                },
                questions: [
                  {
                    questionNumber: 10,
                    prompt: "Place",
                    acceptedAnswers: ["(the) museum"],
                    explanation: "1. Answer: museum Giải thích: Người nói nhắc tới bảo tàng.",
                    points: 1,
                  },
                  {
                    questionNumber: 11,
                    prompt: "Landmark",
                    acceptedAnswers: [],
                    points: 1,
                  },
                ],
              },
              {
                groupType: "map_labelling",
                instructions: "Label the map.",
                config: {
                  labels: [{ id: "A", label: "Library" }],
                },
                questions: [
                  {
                    questionNumber: 12,
                    prompt: "Library",
                    acceptedAnswers: ["A"],
                    points: 1,
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const parsed = CreateExamSchema.shape.body.safeParse(result.draft);
    expect(parsed.success).toBe(true);

    const group0 = result.draft.sections[0].questionGroups[0];
    expect(group0.config.maxWords).toBe(2);
    expect(group0.config.template).toBe("Visit the [1] near [2].");
    expect(group0.questions[0].questionNumber).toBe(1);
    expect(group0.questions[0].acceptedAnswers).toEqual(["the museum", "museum"]);
    expect(group0.questions[0].explanation).toBeDefined();
    expect(group0.questions[0].explanation).not.toMatch(/^1\.\s*Giải thích:/i);
    expect(group0.questions[0].explanation?.length).toBeGreaterThan(0);

    const warningCodes = result.warnings.map((w) => w.code);
    expect(warningCodes).toContain("missing_answer");
    expect(warningCodes).toContain("needs_image");
    expect(warningCodes).toContain("needs_audio");
  });

  it("populates default options for true_false_not_given and yes_no_not_given when missing", () => {
    const result = postprocessExamImportDraft({
      aiStructure: {
        title: "TFNG & YNNG Defaults",
        kind: "practice",
        durationMinutes: 20,
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            passageText: "Sample passage text.",
            questionGroups: [
              {
                groupType: "true_false_not_given",
                instructions: "Choose TRUE, FALSE or NOT GIVEN.",
                config: {},
                questions: [{ questionNumber: 1, prompt: "Q1", acceptedAnswers: ["TRUE"], points: 1 }],
              },
              {
                groupType: "yes_no_not_given",
                instructions: "Choose YES, NO or NOT GIVEN.",
                config: { options: [] },
                questions: [{ questionNumber: 2, prompt: "Q2", acceptedAnswers: ["NO"], points: 1 }],
              },
            ],
            questions: [],
          },
        ],
        warnings: [],
      },
    });

    expect(result.draft.sections[0].questionGroups[0].config.options).toEqual([
      { id: "TRUE", text: "TRUE" },
      { id: "FALSE", text: "FALSE" },
      { id: "NOT GIVEN", text: "NOT GIVEN" },
    ]);
    expect(result.draft.sections[0].questionGroups[1].config.options).toEqual([
      { id: "YES", text: "YES" },
      { id: "NO", text: "NO" },
      { id: "NOT GIVEN", text: "NOT GIVEN" },
    ]);
  });

  it("omits promptDoc for non-writing questions and templateDoc for table_completion while keeping writing promptDoc", () => {
    const result = postprocessExamImportDraft({
      aiStructure: {
        title: "Non-Writing PromptDoc Test",
        kind: "practice",
        durationMinutes: 60,
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            passageText: "Sample passage.",
            questionGroups: [
              {
                groupType: "matching_headings",
                instructions: "Match headings.",
                config: {
                  headingsPool: [{ id: "i", text: "Intro" }],
                },
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Paragraph A",
                    acceptedAnswers: ["i"],
                    points: 1,
                  },
                ],
              },
              {
                groupType: "table_completion",
                instructions: "Complete the table.",
                config: {
                  template: "| Col A | Col B |\n| --- | --- |\n| Val | [2] |",
                },
                questions: [
                  {
                    questionNumber: 2,
                    prompt: "",
                    acceptedAnswers: ["answer"],
                    points: 1,
                  },
                ],
              },
            ],
            questions: [],
          },
          {
            skill: "writing",
            part: 1,
            title: "Task 1",
            questionGroups: [
              {
                groupType: "writing_task_1",
                instructions: "Summarize the chart.",
                config: { minWords: 150 },
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "The chart shows energy use.",
                    acceptedAnswers: [],
                    points: 1,
                  },
                ],
              },
            ],
            questions: [],
          },
        ],
        warnings: [],
      },
    });

    const readingGroups = result.draft.sections[0].questionGroups;
    expect(readingGroups[0].questions[0].prompt).toBe("Paragraph A");
    expect(readingGroups[0].questions[0].promptDoc).toBeUndefined();
    expect(readingGroups[1].config.templateDoc).toBeUndefined();
    expect(readingGroups[1].config.template).toContain("| Col A | Col B |");
    expect(result.draft.sections[1].questionGroups[0].questions[0].promptDoc).toBeDefined();
  });
});

describe("exam-import.worker handleExamImportJob", () => {
  const userId = new mongoose.Types.ObjectId();
  const importJobId = new mongoose.Types.ObjectId();
  const aiJobId = new mongoose.Types.ObjectId();
  const prevKey = env.OPENROUTER_API_KEY;
  const prevEnabled = env.AI_FEATURES_ENABLED;

  beforeEach(() => {
    env.OPENROUTER_API_KEY = "test-key";
    env.AI_FEATURES_ENABLED = true;
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
    vi.spyOn(AiUsageLogModel, "create").mockResolvedValue({} as never);
  });

  afterEach(() => {
    env.OPENROUTER_API_KEY = prevKey;
    env.AI_FEATURES_ENABLED = prevEnabled;
    vi.restoreAllMocks();
  });

  it("transitions uploaded -> extracting -> parsing -> ready, saves extracted snapshot & valid draft", async () => {
    const statusHistory: string[] = [];
    const storedJob: Record<string, unknown> = {
      _id: importJobId,
      createdBy: userId,
      status: "uploaded",
      sourceType: "text",
      source: {
        rawText:
          "Reading Passage 1: The History of Glass.\nQuestion 1: Glass was first made in Egypt. TRUE/FALSE/NOT GIVEN.\nAnswer: 1. TRUE. Explanation: Paragraph 1 states Egypt.",
        originalName: "pasted.txt",
        size: 160,
      },
      hints: { kind: "practice", skill: "reading", title: "History of Glass" },
      warnings: [],
      attemptCount: 0,
    };

    vi.spyOn(ExamImportJobModel, "findById").mockResolvedValue(storedJob as never);
    vi.spyOn(ExamImportJobModel, "findByIdAndUpdate").mockImplementation((async (
      _id: unknown,
      update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }
    ) => {
      if (update.$set) {
        Object.assign(storedJob, update.$set);
        if (typeof update.$set.status === "string") {
          statusHistory.push(update.$set.status);
        }
      }
      return { ...storedJob } as never;
    }) as never);

    const mockClient = {
      chatCompletion: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          title: "History of Glass",
          kind: "practice",
          durationMinutes: 20,
          sections: [
            {
              skill: "reading",
              part: 1,
              title: "Passage 1",
              passageText: "The History of Glass.",
              questionGroups: [
                {
                  groupType: "true_false_not_given",
                  instructions: "Do the following statements agree?",
                  config: {},
                  questions: [
                    {
                      questionNumber: 1,
                      prompt: "Glass was first made in Egypt.",
                      acceptedAnswers: ["TRUE"],
                      explanation: "1. TRUE Explanation: Paragraph 1 states Egypt.",
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
        model: "deepseek/deepseek-chat",
        usage: { promptTokens: 200, completionTokens: 100, costUsd: 0.001 },
        latencyMs: 150,
      }),
    } as unknown as OpenRouterClient;

    const putObjectBuffer = vi.fn().mockResolvedValue(undefined);

    const aiJob = {
      _id: aiJobId,
      type: "exam_import_parse",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "import_job", id: importJobId },
      idempotencyKey: "idem-import-1",
      attempts: 1,
    } as unknown as IAiJob;

    const result = await handleExamImportJob(aiJob, {
      client: mockClient,
      putObjectBuffer,
    });

    expect(statusHistory).toEqual(["extracting", "parsing", "ready"]);
    expect(putObjectBuffer).toHaveBeenCalledWith(
      expect.any(String),
      `imports/${importJobId.toString()}/extracted.json`,
      expect.any(Buffer),
      "application/json"
    );
    expect(storedJob.status).toBe("ready");
    expect(CreateExamSchema.shape.body.safeParse(storedJob.draft).success).toBe(true);
    expect(result).toEqual({
      collection: ExamImportJobModel.collection.name,
      id: importJobId,
    });
  });

  it("emits points_over_40 and count_mismatch warnings when section points > 40 or numbering mismatches", () => {
    const questions = Array.from({ length: 5 }, (_, idx) => ({
      questionNumber: idx === 4 ? 10 : idx + 1,
      prompt: `Question ${idx + 1}`,
      acceptedAnswers: ["A"],
      points: 10,
    }));

    const out = postprocessExamImportDraft({
      rawText: "Questions 1-10",
      aiStructure: {
        title: "Over 40 Test",
        kind: "mock",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            questionGroups: [
              {
                groupType: "multiple_choice_single",
                instructions: "Choose A-D",
                config: {
                  options: [
                    { id: "A", text: "Opt A" },
                    { id: "B", text: "Opt B" },
                  ],
                },
                questions,
              },
            ],
          },
        ],
      },
    });

    const codes = out.warnings.map((w) => w.code);
    expect(codes).toContain("points_over_40");
    expect(codes).toContain("count_mismatch");
  });

  it("registers exam_import_parse handler on AiJobWorker", () => {
    const worker = new AiJobWorker();
    const spy = vi.spyOn(worker, "registerHandler");
    registerExamImportHandler(worker);
    expect(spy).toHaveBeenCalledWith("exam_import_parse", handleExamImportJob);
  });

  it("keeps ExamImportJob non-failed on transient retryable errors until final attempt or non-retryable error", async () => {
    const storedJob: Record<string, unknown> = {
      _id: importJobId,
      createdBy: userId,
      status: "uploaded",
      sourceType: "text",
      source: {
        rawText: "Reading Passage 1: Urban microclimates across cities.",
        originalName: "pasted.txt",
        size: 52,
      },
      hints: { kind: "practice" },
      warnings: [],
      attemptCount: 0,
    };

    vi.spyOn(ExamImportJobModel, "findById").mockResolvedValue(storedJob as never);
    vi.spyOn(ExamImportJobModel, "findByIdAndUpdate").mockImplementation((async (
      _id: unknown,
      update: { $set?: Record<string, unknown> }
    ) => {
      if (update.$set) Object.assign(storedJob, update.$set);
      return { ...storedJob } as never;
    }) as never);

    const retryableClient = {
      chatCompletion: vi
        .fn()
        .mockRejectedValue(
          new AiProviderError("Upstream 503", { retryable: true, upstreamStatus: 503 })
        ),
    } as unknown as OpenRouterClient;

    // Attempt 1 of 3 (will be requeued by AiJobWorker) -> ExamImportJob stays at "parsing", NOT "failed"
    const attempt1Job = {
      _id: aiJobId,
      type: "exam_import_parse",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "import_job", id: importJobId },
      idempotencyKey: "idem-retry-1",
      attempts: 1,
    } as unknown as IAiJob;

    await expect(
      handleExamImportJob(attempt1Job, {
        client: retryableClient,
        maxAttempts: 3,
        putObjectBuffer: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toBeInstanceOf(AiProviderError);
    expect(storedJob.status).toBe("parsing");
    expect(storedJob.error).toBeUndefined();

    // Attempt 3 of 3 (final attempt) -> ExamImportJob transitions to "failed"
    const attempt3Job = { ...attempt1Job, attempts: 3 } as unknown as IAiJob;
    await expect(
      handleExamImportJob(attempt3Job, {
        client: retryableClient,
        maxAttempts: 3,
        putObjectBuffer: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toBeInstanceOf(AiProviderError);
    expect(storedJob.status).toBe("failed");
    expect(storedJob.error).toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
    });

    // Non-retryable error on attempt 1 -> immediately marks ExamImportJob "failed"
    storedJob.status = "uploaded";
    delete storedJob.error;
    const nonRetryableClient = {
      chatCompletion: vi
        .fn()
        .mockRejectedValue(
          new AiProviderError("Insufficient credit", { retryable: false, upstreamStatus: 402 })
        ),
    } as unknown as OpenRouterClient;

    await expect(
      handleExamImportJob(attempt1Job, {
        client: nonRetryableClient,
        maxAttempts: 3,
        putObjectBuffer: vi.fn().mockResolvedValue(undefined),
      })
    ).rejects.toBeInstanceOf(AiProviderError);
    expect(storedJob.status).toBe("failed");
    expect(storedJob.error).toMatchObject({
      code: "AI_PROVIDER_UNAVAILABLE",
    });
  });

  it("marks ExamImportJob as failed with Vietnamese error when extraction fails", async () => {
    const storedJob: Record<string, unknown> = {
      _id: importJobId,
      createdBy: userId,
      status: "uploaded",
      sourceType: "text",
      source: {
        rawText: "   ",
        originalName: "empty.txt",
        size: 3,
      },
      hints: { kind: "practice" },
      warnings: [],
      attemptCount: 0,
    };

    vi.spyOn(ExamImportJobModel, "findById").mockResolvedValue(storedJob as never);
    vi.spyOn(ExamImportJobModel, "findByIdAndUpdate").mockImplementation((async (
      _id: unknown,
      update: { $set?: Record<string, unknown> }
    ) => {
      if (update.$set) Object.assign(storedJob, update.$set);
      return { ...storedJob } as never;
    }) as never);

    const aiJob = {
      _id: aiJobId,
      type: "exam_import_parse",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "import_job", id: importJobId },
      idempotencyKey: "idem-import-fail",
      attempts: 1,
    } as unknown as IAiJob;

    await expect(handleExamImportJob(aiJob)).rejects.toMatchObject({
      errorCode: "IMPORT_PARSE_FAILED",
    });

    expect(storedJob.status).toBe("failed");
    expect(storedJob.error).toMatchObject({
      code: "IMPORT_PARSE_FAILED",
      message: expect.any(String),
    });
  });

  it("defers ExamImportJob failed transition on retryable error under AiJobWorker until maxAttempts is exhausted", async () => {
    const worker = new AiJobWorker({ concurrency: 1, maxAttempts: 2 });
    registerExamImportHandler(worker);

    const storedImport = {
      _id: importJobId,
      createdBy: userId,
      status: "uploaded",
      sourceType: "text",
      source: {
        rawText: "Reading Passage 1: The ocean currents.",
        originalName: "pasted.txt",
        size: 38,
      },
      hints: { kind: "practice" },
      warnings: [],
      attemptCount: 1,
    };

    vi.spyOn(ExamImportJobModel, "findById").mockResolvedValue(storedImport as never);
    const importUpdateSpy = vi
      .spyOn(ExamImportJobModel, "updateOne")
      .mockResolvedValue({ acknowledged: true, matchedCount: 1 } as never);
    vi.spyOn(minioClient, "putObject").mockResolvedValue({} as never);
    vi.spyOn(aiJsonModule, "chatJson").mockRejectedValue(
      new AiProviderError("Upstream 503", { retryable: true, upstreamStatus: 503 })
    );

    const storedAiJob = {
      _id: aiJobId,
      type: "exam_import_parse",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "import_job", id: importJobId },
      idempotencyKey: `exam_import:${importJobId.toString()}:attempt:1`,
      attempts: 1,
      runAfter: new Date(),
      lockedUntil: new Date(Date.now() + 60_000),
      progress: 0,
    } as unknown as IAiJob;

    vi.spyOn(AiJobModel, "findOneAndUpdate").mockImplementation((async (
      _filter: unknown,
      update: { $set?: Record<string, unknown> }
    ) => {
      if (update.$set) Object.assign(storedAiJob, update.$set);
      return { ...storedAiJob } as never;
    }) as never);

    // Attempt 1 of 2: job requeued, ExamImportJob NOT marked failed
    await worker.processJob({ ...storedAiJob } as unknown as IAiJob);
    expect(storedAiJob.status).toBe("queued");
    expect(
      importUpdateSpy.mock.calls.some(
        (call) => (call[1] as { $set?: { status?: string } })?.$set?.status === "failed"
      )
    ).toBe(false);

    // Attempt 2 of 2: job fails permanently, failAiJobTarget marks ExamImportJob failed
    storedAiJob.status = "running";
    storedAiJob.attempts = 2;
    storedAiJob.lockedUntil = new Date(Date.now() + 60_000);
    await worker.processJob({ ...storedAiJob } as unknown as IAiJob);
    expect(storedAiJob.status).toBe("failed");
    expect(importUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ _id: importJobId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", aiJobId }),
      })
    );
  });
});
