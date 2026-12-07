import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError } from "../../common/errors/AppError.js";
import * as minioConfig from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import {
  CreateCollectionSchema,
  UpdateCollectionSchema,
} from "../collections/collection.validation.js";
import { MediaModel } from "../media/media.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { CreateQuestionSchema, ListQuestionsSchema } from "../questions/question.validation.js";
import { clone } from "./exam-lifecycle.service.js";
import {
  collectExamReferencedMediaIds,
  collectExamSkills,
  examContentSignature,
  SKILL_ORDER,
} from "./exam.mapper.js";
import { ExamModel, type IExam } from "./exam.model.js";
import { validateExamReadyForPublish } from "./exam.publish-validator.js";
import { create, getById, update, updateCurriculum } from "./exam.service.js";
import type { ExamDetail } from "./exam.types.js";
import { CreateExamSchema, UpdateExamSchema } from "./exam.validation.js";

const oid = () => new mongoose.Types.ObjectId();

afterEach(() => {
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

describe("Speaking Enum Ripple (Question, Collection, Exam)", () => {
  it("accepts skill 'speaking' and speaking_part_1..3 in QuestionModel & Question validation", async () => {
    const doc = new QuestionModel({
      skill: "speaking",
      part: 1,
      groupType: "speaking_part_1",
      instructions: "Answer the questions.",
      questions: [{ prompt: "Where do you live?" }],
      createdBy: oid(),
    });
    await expect(doc.validate()).resolves.toBeUndefined();

    expect(
      CreateQuestionSchema.safeParse({
        body: {
          skill: "speaking",
          part: 2,
          groupType: "speaking_part_2",
          instructions: "Describe a book.",
          questions: [{ prompt: "Describe a book you enjoyed." }],
        },
      }).success
    ).toBe(true);

    expect(ListQuestionsSchema.safeParse({ query: { skill: "speaking" } }).success).toBe(true);
  });

  it("accepts 'speaking' in CollectionModel and up to 4 skills in Collection validation", async () => {
    const col = new CollectionModel({
      name: "Speaking Masterclass",
      skills: ["listening", "reading", "writing", "speaking"],
      createdBy: oid(),
    });
    await expect(col.validate()).resolves.toBeUndefined();

    expect(
      CreateCollectionSchema.safeParse({
        body: {
          name: "Full 4 Skills",
          skills: ["listening", "reading", "writing", "speaking"],
        },
      }).success
    ).toBe(true);

    expect(
      UpdateCollectionSchema.safeParse({
        params: { id: oid().toString() },
        body: { skills: ["speaking"] },
      }).success
    ).toBe(true);
  });

  it("includes 'speaking' in SKILL_ORDER and collectExamSkills", () => {
    expect(SKILL_ORDER).toEqual(["listening", "reading", "writing", "speaking"]);
    expect(
      collectExamSkills([
        { skill: "speaking" },
        { skill: "reading" },
        { skill: "speaking" },
        { skill: "listening" },
      ])
    ).toEqual(["listening", "reading", "speaking"]);
  });

  it("validates ExamModel with speaking section and speakingSupport", async () => {
    const sampleAudioId = oid();
    const doc = new ExamModel({
      title: "Speaking Full Test",
      kind: "practice",
      scoringMode: "raw",
      createdBy: oid(),
      sections: [
        {
          skill: "speaking",
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              groupType: "speaking_part_1",
              instructions: "Interview",
              config: { answerTimeSeconds: 30 },
              questions: [
                {
                  questionNumber: 1,
                  prompt: "Do you like music?",
                  acceptedAnswers: [],
                  points: 1,
                  speakingSupport: {
                    sampleAnswerText: "Yes, I really enjoy listening to acoustic music.",
                    sampleAnswerAudioMediaId: sampleAudioId,
                    sampleSentenceTimings: [{ start: 0, end: 3.5 }],
                    builder: {
                      directAnswer: "Yes, I am really into acoustic music.",
                      reason: "It helps me unwind after studying.",
                      example: "For instance, I listen to it every evening.",
                      conclusion: "So music is part of my daily routine.",
                    },
                    suggestedVocabulary: ["unwind", "acoustic melody"],
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    await expect(doc.validate()).resolves.toBeUndefined();
  });
});

describe("Speaking Validation Rules in CreateExamSchema / UpdateExamSchema", () => {
  const validAudioId = oid().toString();

  it("accepts valid speaking Part 1, Part 2, Part 3 sections and config fields", () => {
    const parsed = CreateExamSchema.safeParse({
      body: {
        title: "Speaking Mock 01",
        kind: "mock",
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                config: {
                  answerTimeSeconds: 30,
                  introAudioMediaId: validAudioId,
                  topics: [{ topicName: "Hometown", questions: ["Where are you from?"] }],
                },
                questions: [{ questionNumber: 1, prompt: "Where are you from?" }],
              },
            ],
          },
          {
            skill: "speaking",
            part: 2,
            questionGroups: [
              {
                groupType: "speaking_part_2",
                config: {
                  prepTimeSeconds: 60,
                  speakTimeSeconds: 120,
                  cueCard: "Describe a place you like to visit.",
                  bulletPoints: ["Where it is", "How often you go there"],
                },
                questions: [{ questionNumber: 2, prompt: "Describe a place you like to visit." }],
              },
            ],
          },
          {
            skill: "speaking",
            part: 3,
            questionGroups: [
              {
                groupType: "speaking_part_3",
                config: {
                  answerTimeSeconds: 45,
                  questions: ["Why do people travel?"],
                },
                questions: [{ questionNumber: 3, prompt: "Why do people travel?" }],
              },
            ],
          },
        ],
      },
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects speaking section with part outside 1..3", () => {
    const res = CreateExamSchema.safeParse({
      body: {
        title: "Invalid Speaking Part 4",
        sections: [
          {
            skill: "speaking",
            part: 4,
            questionGroups: [],
          },
        ],
      },
    });

    expect(res.success).toBe(false);
  });

  it("rejects mismatched speaking_part_N and speaking_part_* in non-speaking sections", () => {
    // Part 1 with speaking_part_2
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Mismatch Part",
          sections: [
            {
              skill: "speaking",
              part: 1,
              questionGroups: [{ groupType: "speaking_part_2", questions: [] }],
            },
          ],
        },
      }).success
    ).toBe(false);

    // Speaking with objective groupType
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Objective in Speaking",
          sections: [
            {
              skill: "speaking",
              part: 1,
              questionGroups: [{ groupType: "short_answer", questions: [] }],
            },
          ],
        },
      }).success
    ).toBe(false);

    // Reading with speaking_part_1
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Speaking in Reading",
          sections: [
            {
              skill: "reading",
              part: 1,
              questionGroups: [{ groupType: "speaking_part_1", questions: [] }],
            },
          ],
        },
      }).success
    ).toBe(false);
  });

  it("validates speaking config bounds and speakingSupport field limits", () => {
    const invalidPrep = CreateExamSchema.safeParse({
      body: {
        title: "Invalid Prep",
        sections: [
          {
            skill: "speaking",
            part: 2,
            questionGroups: [
              {
                groupType: "speaking_part_2",
                config: { prepTimeSeconds: 10 },
                questions: [],
              },
            ],
          },
        ],
      },
    });
    expect(invalidPrep.success).toBe(false);

    const invalidSpeak = CreateExamSchema.safeParse({
      body: {
        title: "Invalid Speak",
        sections: [
          {
            skill: "speaking",
            part: 2,
            questionGroups: [
              {
                groupType: "speaking_part_2",
                config: { speakTimeSeconds: 200 },
                questions: [],
              },
            ],
          },
        ],
      },
    });
    expect(invalidSpeak.success).toBe(false);

    const invalidAnswerSec = CreateExamSchema.safeParse({
      body: {
        title: "Invalid AnswerSec",
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                config: { answerTimeSeconds: 5 },
                questions: [],
              },
            ],
          },
        ],
      },
    });
    expect(invalidAnswerSec.success).toBe(false);

    const invalidIntroAudio = CreateExamSchema.safeParse({
      body: {
        title: "Invalid IntroAudio",
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                config: { introAudioMediaId: "not-an-object-id" },
                questions: [],
              },
            ],
          },
        ],
      },
    });
    expect(invalidIntroAudio.success).toBe(false);

    const invalidSupportLimits = CreateExamSchema.safeParse({
      body: {
        title: "Invalid speakingSupport",
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    speakingSupport: {
                      sampleAnswerText: "a".repeat(3001),
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(invalidSupportLimits.success).toBe(false);

    const invalidVocabCount = UpdateExamSchema.safeParse({
      params: { id: oid().toString() },
      body: {
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    speakingSupport: {
                      suggestedVocabulary: Array.from({ length: 13 }, (_, i) => `word${i}`),
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(invalidVocabCount.success).toBe(false);

    const invalidBuilderLen = UpdateExamSchema.safeParse({
      params: { id: oid().toString() },
      body: {
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    speakingSupport: {
                      builder: { directAnswer: "x".repeat(501) },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(invalidBuilderLen.success).toBe(false);
  });
});

describe("Speaking Exam Round-Trip, Content Signature, Media Collection, and Clone", () => {
  it("preserves speakingSupport, introAudioMediaId, and audioIntroEndSeconds across create -> getById -> update -> clone", async () => {
    const teacherId = oid();
    const examId = oid();
    const secId = oid();
    const groupId = oid();
    const qId = oid();
    const introAudioId = oid();
    const sampleAudioId = oid();
    const sampleDocImgId = oid();

    const speakingSupportInput = {
      sampleAnswerText: "I live in Hanoi, which is the vibrant capital of Vietnam.",
      sampleAnswerDoc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Sample doc" }] },
          { type: "image", attrs: { mediaId: sampleDocImgId.toString() } },
        ],
      },
      sampleAnswerAudioMediaId: sampleAudioId.toString(),
      sampleSentenceTimings: [{ start: 0.2, end: 4.1 }],
      builder: {
        directAnswer: "I currently live in Hanoi.",
        reason: "My university and family are here.",
        example: "For example, I walk around Hoan Kiem Lake on weekends.",
        conclusion: "It is a lively city that suits me well.",
      },
      suggestedVocabulary: ["vibrant capital", "unwind"],
    };

    let storedExam: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      const d = doc as Record<string, unknown>;
      storedExam = {
        ...d,
        _id: examId,
        contentRevision: 0,
        sections: (d.sections as Array<Record<string, unknown>>).map((s) => ({
          ...s,
          _id: s._id ?? secId,
          questionGroups: (s.questionGroups as Array<Record<string, unknown>>).map((g) => ({
            ...g,
            _id: g._id ?? groupId,
            questions: (g.questions as Array<Record<string, unknown>>).map((q) => ({
              ...q,
              _id: q._id ?? qId,
            })),
          })),
        })),
        toObject() {
          return this;
        },
        save: vi.fn().mockImplementation(async () => storedExam),
      };
      return Promise.resolve(storedExam) as never;
    });

    await create(
      {
        title: "Speaking Practice Part 1",
        kind: "practice",
        durationMinutes: 15,
        sections: [
          {
            skill: "speaking",
            part: 1,
            title: "Speaking Part 1",
            audioIntroEndSeconds: 12,
            mediaIds: [],
            questionGroups: [
              {
                groupType: "speaking_part_1",
                instructions: "Answer each question.",
                config: {
                  answerTimeSeconds: 30,
                  introAudioMediaId: introAudioId.toString(),
                },
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Where do you live?",
                    acceptedAnswers: [],
                    points: 1,
                    mediaIds: [],
                    speakingSupport: speakingSupportInput,
                  },
                ],
              },
            ],
          },
        ],
      } as never,
      teacherId.toString()
    );

    // collectExamReferencedMediaIds via richMediaIds
    expect((storedExam?.richMediaIds as mongoose.Types.ObjectId[]).map(String).sort()).toEqual(
      [introAudioId, sampleAudioId, sampleDocImgId].map(String).sort()
    );

    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: introAudioId, key: "uploads/audio/intro.mp3", type: "audio", originalName: "intro.mp3" },
        { _id: sampleAudioId, key: "uploads/audio/sample.mp3", type: "audio", originalName: "sample.mp3" },
        { _id: sampleDocImgId, key: "uploads/image/cue.png", type: "image", originalName: "cue.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(ExamModel, "findById").mockImplementation(() => ({
      populate: vi.fn().mockResolvedValue(storedExam),
      ...storedExam,
    }) as never);

    // GET
    const detail = (await getById(examId.toString(), teacherId.toString(), "teacher")) as ExamDetail;
    const serializedGroup = detail.sections[0]?.questionGroups[0];
    const serializedQ = serializedGroup?.questions[0] as unknown as {
      speakingSupport?: {
        sampleAnswerText?: string;
        sampleAnswerDoc?: unknown;
        sampleAnswerAudioMediaId?: string;
        sampleAnswerAudioUrl?: string;
        sampleSentenceTimings?: Array<{ start: number; end: number }>;
        builder?: Record<string, string>;
        suggestedVocabulary?: string[];
      };
    };

    expect(detail.sections[0]?.audioIntroEndSeconds).toBe(12);
    expect(serializedGroup?.config?.introAudioUrl).toBe(
      "https://cdn.example.com/uploads/audio/intro.mp3"
    );
    expect(serializedQ.speakingSupport).toMatchObject({
      sampleAnswerText: speakingSupportInput.sampleAnswerText,
      sampleAnswerDoc: speakingSupportInput.sampleAnswerDoc,
      sampleAnswerAudioMediaId: sampleAudioId.toString(),
      sampleAnswerAudioUrl: "https://cdn.example.com/uploads/audio/sample.mp3",
      sampleSentenceTimings: speakingSupportInput.sampleSentenceTimings,
      builder: speakingSupportInput.builder,
      suggestedVocabulary: speakingSupportInput.suggestedVocabulary,
    });
    expect(detail.richMedia?.[sampleDocImgId.toString()]).toBe(
      "https://cdn.example.com/uploads/image/cue.png"
    );

    // Changing speakingSupport must NOT change examContentSignature or bump contentRevision
    const sigBefore = examContentSignature(
      (storedExam as unknown as IExam).sections
    );
    const updatedSupport = {
      ...speakingSupportInput,
      sampleAnswerText: "Updated sample answer text.",
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    await update(
      examId.toString(),
      {
        sections: [
          {
            _id: secId.toString(),
            skill: "speaking",
            part: 1,
            title: "Speaking Part 1",
            // Omit audioIntroEndSeconds to verify preservation across PUT
            mediaIds: [],
            questionGroups: [
              {
                _id: groupId.toString(),
                groupType: "speaking_part_1",
                instructions: "Answer each question.",
                config: {
                  answerTimeSeconds: 30,
                  introAudioMediaId: introAudioId.toString(),
                },
                questions: [
                  {
                    _id: qId.toString(),
                    questionNumber: 1,
                    prompt: "Where do you live?",
                    acceptedAnswers: [],
                    points: 1,
                    mediaIds: [],
                    speakingSupport: updatedSupport,
                  },
                ],
              },
            ],
          },
        ],
      } as never,
      teacherId.toString(),
      "teacher"
    );

    const sigAfter = examContentSignature((storedExam as unknown as IExam).sections);
    expect(sigAfter).toBe(sigBefore);
    expect((storedExam as unknown as IExam).contentRevision).toBe(0);
    expect((storedExam as unknown as IExam).sections[0].audioIntroEndSeconds).toBe(12);
    expect(
      (storedExam as unknown as IExam).sections[0].questionGroups[0].questions[0].speakingSupport
        ?.sampleAnswerText
    ).toBe("Updated sample answer text.");

    // clone() preserves speakingSupport and audioIntroEndSeconds
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    let clonedPayload: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((payload: unknown) => {
      clonedPayload = payload as Record<string, unknown>;
      return Promise.resolve({
        _id: oid(),
        title: (payload as { title: string }).title,
        status: "draft",
      }) as never;
    });

    await clone(examId.toString(), teacherId.toString(), "teacher");
    const clonedSections = clonedPayload?.sections as IExam["sections"];
    expect(clonedSections[0]?.audioIntroEndSeconds).toBe(12);
    expect(clonedSections[0]?.questionGroups[0]?.questions[0]?.speakingSupport).toMatchObject({
      sampleAnswerText: "Updated sample answer text.",
      builder: speakingSupportInput.builder,
      suggestedVocabulary: speakingSupportInput.suggestedVocabulary,
    });
    expect((clonedPayload?.richMediaIds as mongoose.Types.ObjectId[]).map(String).sort()).toEqual(
      [introAudioId, sampleAudioId, sampleDocImgId].map(String).sort()
    );
  });

  it("collectExamReferencedMediaIds handles introAudioMediaId and sampleAnswerAudioMediaId", () => {
    const introId = oid();
    const sampleAudioId = oid();
    const ids = collectExamReferencedMediaIds({
      sections: [
        {
          _id: oid(),
          skill: "speaking",
          part: 1,
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_1",
              instructions: "",
              config: { introAudioMediaId: introId.toString() },
              questions: [
                {
                  _id: oid(),
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: [],
                  points: 1,
                  speakingSupport: {
                    sampleAnswerAudioMediaId: sampleAudioId,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(ids.sort()).toEqual([introId.toString(), sampleAudioId.toString()].sort());
  });
});

describe("Speaking Publish Validation & updateCurriculum", () => {
  it("skips acceptedAnswers and >40 points checks for speaking, and validates Part 1/2/3 prompts & Part 2 single question", () => {
    const validSpeakingExam = {
      _id: oid(),
      title: "Speaking Full",
      kind: "mock",
      durationMinutes: 15,
      sections: [
        {
          _id: oid(),
          skill: "speaking",
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_1",
              instructions: "",
              config: {},
              questions: Array.from({ length: 45 }, (_, idx) => ({
                _id: oid(),
                questionNumber: idx + 1,
                prompt: `Part 1 Question ${idx + 1}`,
                acceptedAnswers: [],
                points: 1,
              })),
            },
          ],
        },
        {
          _id: oid(),
          skill: "speaking",
          part: 2,
          title: "Part 2",
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_2",
              instructions: "",
              config: { cueCard: "Describe a memorable trip" },
              questions: [
                {
                  _id: oid(),
                  questionNumber: 46,
                  prompt: "",
                  acceptedAnswers: [],
                  points: 1,
                },
              ],
            },
          ],
        },
        {
          _id: oid(),
          skill: "speaking",
          part: 3,
          title: "Part 3",
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_3",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: oid(),
                  questionNumber: 47,
                  prompt: "",
                  promptDoc: {
                    type: "doc",
                    content: [{ type: "paragraph", content: [{ type: "text", text: "Rich prompt" }] }],
                  },
                  acceptedAnswers: [],
                  points: 1,
                },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;

    expect(() => validateExamReadyForPublish(validSpeakingExam)).not.toThrow();

    // Part 2 with 2 questions must fail
    const twoQuestionsPart2 = {
      _id: oid(),
      title: "Bad Part 2",
      kind: "practice",
      durationMinutes: 15,
      sections: [
        {
          _id: oid(),
          skill: "speaking",
          part: 2,
          title: "Part 2",
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_2",
              instructions: "",
              config: { cueCard: "Cue card" },
              questions: [
                { _id: oid(), questionNumber: 1, prompt: "Q1", acceptedAnswers: [], points: 1 },
                { _id: oid(), questionNumber: 2, prompt: "Q2", acceptedAnswers: [], points: 1 },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;
    expect(() => validateExamReadyForPublish(twoQuestionsPart2)).toThrow(BadRequestError);

    // Speaking question with no prompt and no promptDoc (and no cueCard for Part 2) must fail
    const emptyPromptPart1 = {
      _id: oid(),
      title: "Empty Prompt",
      kind: "practice",
      durationMinutes: 15,
      sections: [
        {
          _id: oid(),
          skill: "speaking",
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              _id: oid(),
              groupType: "speaking_part_1",
              instructions: "",
              config: {},
              questions: [
                { _id: oid(), questionNumber: 1, prompt: "   ", acceptedAnswers: [], points: 1 },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;
    expect(() => validateExamReadyForPublish(emptyPromptPart1)).toThrow(BadRequestError);
  });

  it("caps single-section speaking practice updateCurriculum part sync at maxPart = 3", async () => {
    const teacherId = oid();
    const examId = oid();
    const examDoc = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      sections: [{ skill: "speaking", part: 1, title: "Speaking Part 1" }],
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValue(examDoc as never);

    await updateCurriculum(
      examId.toString(),
      { collectionName: "Topic Pack", part: 3 },
      teacherId.toString(),
      "teacher"
    );
    expect(examDoc.sections[0].part).toBe(3);
    expect(examDoc.sections[0].title).toBe("Speaking Part 3");

    // part: 4 must NOT overwrite speaking section part beyond 3
    await updateCurriculum(
      examId.toString(),
      { collectionName: "Topic Pack", part: 4 },
      teacherId.toString(),
      "teacher"
    );
    expect(examDoc.sections[0].part).toBe(3);
  });
});
