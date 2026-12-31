import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as minioConfig from "../../config/minio.js";
import type { IExam } from "../exams/exam.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import {
  applyQuestionOrder,
  buildCandidateExam,
  collectCandidateQuestionIds,
  collectExamMediaIds,
  computeRemainingSeconds,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaMap,
  resolveGroupImageMedia,
  shuffleQuestionIds,
  stripGroupConfig,
  toRawExamObject,
} from "./attempt-candidate.builder.js";
import type { CandidateExam } from "./attempt.types.js";

function makeGroupQuestion(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    questionNumber: 1,
    prompt: "Write the answer.",
    acceptedAnswers: ["secret-answer"],
    points: 1,
    explanation: "secret-explanation",
    mediaIds: [] as unknown[],
    ...overrides,
  };
}

function makeGroup(overrides: Record<string, unknown> = {}) {
  const { questions, ...rest } = overrides;
  return {
    _id: new mongoose.Types.ObjectId(),
    groupType: "form_completion",
    instructions: "",
    config: {},
    questions: (questions as unknown[] | undefined) ?? [makeGroupQuestion()],
    ...rest,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("computeRemainingSeconds", () => {
  it("floors the remaining duration in seconds", () => {
    const now = Date.now();
    const expiresAt = new Date(now + 90_500);

    expect(computeRemainingSeconds(expiresAt, now)).toBe(90);
  });

  it("never returns a negative value", () => {
    const now = Date.now();
    const expiresAt = new Date(now - 5_000);

    expect(computeRemainingSeconds(expiresAt, now)).toBe(0);
  });
});

describe("toRawExamObject", () => {
  it("calls toObject() on Mongoose-like documents and returns plain objects directly", () => {
    const raw = {
      _id: new mongoose.Types.ObjectId(),
      title: "Plain Exam",
      sections: [],
    };
    const doc = {
      toObject: vi.fn().mockReturnValue(raw),
    } as unknown as IExam;

    expect(toRawExamObject(doc)).toBe(raw);
    expect(toRawExamObject(raw)).toBe(raw);
  });
});

describe("resolveGroupImageMedia", () => {
  it("resolves group image with presigned metadata originalName and falls back to empty string for raw Map", async () => {
    const imageId = new mongoose.Types.ObjectId();
    const mediaDoc = {
      _id: imageId,
      key: "images/map.png",
      type: "image" as const,
      originalName: "map.png",
    };

    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([mediaDoc]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/map.png"
    );

    const examStub = {
      _id: new mongoose.Types.ObjectId(),
      title: "Map Exam",
      sections: [
        {
          skill: "listening",
          part: 1,
          mediaIds: [],
          questionGroups: [
            makeGroup({ config: { imageMediaId: imageId.toString() } }),
          ],
        },
      ],
    } as unknown as IExam;

    const presignedMap = await presignMediaMap(examStub, 3600);
    expect(
      resolveGroupImageMedia({ config: { imageMediaId: imageId.toString() } }, presignedMap)
    ).toEqual([
      {
        id: imageId.toString(),
        url: "https://cdn.example.com/presigned/map.png",
        type: "image",
        originalName: "map.png",
      },
    ]);

    const rawMap = new Map([[imageId.toString(), "https://media.local/map.png"]]);
    expect(
      resolveGroupImageMedia({ config: { imageMediaId: imageId.toString() } }, rawMap)
    ).toEqual([
      {
        id: imageId.toString(),
        url: "https://media.local/map.png",
        type: "image",
        originalName: "",
      },
    ]);

    expect(resolveGroupImageMedia({ config: { imageMediaId: "invalid" } }, rawMap)).toEqual([]);
  });
});

describe("buildCandidateExam security whitelist", () => {
  const questionId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();
  const sectionId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  const mockExam = {
    _id: examId,
    title: "Cambridge 18 Test 1",
    kind: "practice",
    scoringMode: "raw",
    durationMinutes: 40,
    isPremium: true,
    postSubmissionResources: {
      solutionVideoUrl: "https://example.com/solution.mp4",
      solutionDocumentUrl: "https://example.com/guide.pdf",
      solutionNotes: "Private solution notes",
      vocabularyItems: [{ word: "ubiquitous", meaning: "khắp mọi nơi" }],
    },
    sections: [
      {
        _id: sectionId,
        skill: "listening",
        part: 1,
        title: "Part 1",
        instructions: "Listen and answer",
        transcript: "Full secret listening transcript",
        mediaIds: [],
        questionGroups: [
          {
            _id: groupId,
            groupType: "note_completion",
            instructions: "Write ONE WORD ONLY",
            config: {
              maxWords: 1,
              template: "Name: {{1}}",
              sampleAnswer: "Secret sample answer text",
              internalScoringNote: "Should never leak",
            },
            questions: [
              {
                _id: questionId,
                questionNumber: 1,
                prompt: "Candidate name",
                acceptedAnswers: ["Harrison", "HARRISON"],
                explanation: "Mentioned at 00:42",
                points: 1,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ],
  } as unknown as IExam;

  it("strips acceptedAnswers, explanation, transcript, sampleAnswer, postSubmissionResources and unwhitelisted config during live attempt", () => {
    const candidate = buildCandidateExam(mockExam, new Map());
    const rawCandidate = candidate as unknown as Record<string, unknown>;

    expect(rawCandidate.postSubmissionResources).toBeUndefined();

    const section = candidate.sections[0];
    expect(section.transcript).toBeNull();

    const group = section.questionGroups[0];
    expect(group.config.maxWords).toBe(1);
    expect(group.config.template).toBe("Name: {{1}}");
    expect(group.config.sampleAnswer).toBeUndefined();
    expect(group.config.internalScoringNote).toBeUndefined();

    const question = group.questions[0] as unknown as Record<string, unknown>;
    expect(question.id).toBe(questionId.toString());
    expect(question.prompt).toBe("Candidate name");
    expect(question.acceptedAnswers).toBeUndefined();
    expect(question.explanation).toBeUndefined();
  });

  it("reveals transcript and sampleAnswer ONLY when includePostSubmitContent is true, while still stripping acceptedAnswers and explanation", () => {
    const reviewExam = buildCandidateExam(mockExam, new Map(), {
      includePostSubmitContent: true,
    });

    const section = reviewExam.sections[0];
    expect(section.transcript).toBe("Full secret listening transcript");

    const group = section.questionGroups[0];
    expect(group.config.sampleAnswer).toBe("Secret sample answer text");
    expect(group.config.internalScoringNote).toBeUndefined();

    const question = group.questions[0] as unknown as Record<string, unknown>;
    expect(question.acceptedAnswers).toBeUndefined();
    expect(question.explanation).toBeUndefined();
  });
});

describe("buildCandidateExam", () => {
  const examStub = {
    toObject: () => ({
      _id: new mongoose.Types.ObjectId(),
      title: "IELTS Mock 01",
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Section 1",
          instructions: "Answer questions 1-10.",
          passageText: undefined,
          mediaIds: [new mongoose.Types.ObjectId()],
          questionGroups: [makeGroup({ questions: [makeGroupQuestion({ points: 2 })] })],
        },
      ],
    }),
  } as unknown as IExam;

  it("defaults disableTextSelection to false", () => {
    const candidate = buildCandidateExam(examStub);
    expect(candidate.disableTextSelection).toBe(false);
  });

  it("exposes disableTextSelection to candidates", () => {
    const examWithBlock = {
      ...examStub,
      disableTextSelection: true,
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithBlock);
    expect(candidate.disableTextSelection).toBe(true);
  });

  it("strips acceptedAnswers and explanation from every question", () => {
    const candidate = buildCandidateExam(examStub);
    const serialized = JSON.stringify(candidate);

    expect(serialized).not.toContain("acceptedAnswers");
    expect(serialized).not.toContain("explanation");
    expect(serialized).not.toContain("secret-answer");
    expect(serialized).not.toContain("secret-explanation");
  });

  it("keeps the candidate-facing question fields", () => {
    const candidate = buildCandidateExam(examStub);
    const question = candidate.sections[0].questionGroups[0].questions[0];

    expect(candidate.title).toBe("IELTS Mock 01");
    expect(candidate.sections[0].skill).toBe("listening");
    expect(question.prompt).toBe("Write the answer.");
    expect(question.points).toBe(2);
  });

  it("heals legacy duplicate/out-of-order numbers and template blanks", () => {
    const legacyExam = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Legacy numbering",
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Part 1",
            questionGroups: [
              makeGroup({
                questions: [
                  makeGroupQuestion({ questionNumber: 6 }),
                  makeGroupQuestion({ questionNumber: 7 }),
                ],
              }),
              makeGroup({
                config: { template: "Name: [1]\nCity: [2]" },
                questions: [
                  makeGroupQuestion({ questionNumber: 2 }),
                  makeGroupQuestion({ questionNumber: 3 }),
                ],
              }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(legacyExam);
    const groups = candidate.sections[0].questionGroups;

    expect(
      groups.flatMap((group) => group.questions.map((q) => q.questionNumber))
    ).toEqual([1, 2, 3, 4]);
    expect(groups[1].config.template).toBe("Name: [3]\nCity: [4]");
  });

  it("populates media URLs for section and question media", () => {
    const sectionMediaDoc = {
      _id: new mongoose.Types.ObjectId(),
      key: "audio/test.mp3",
      type: "audio" as const,
      originalName: "test.mp3",
    };
    const questionMediaDoc = {
      _id: new mongoose.Types.ObjectId(),
      key: "images/diagram.png",
      type: "image" as const,
      originalName: "diagram.png",
    };

    const examWithMedia = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Media Exam",
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Section 1",
            instructions: "Listen",
            passageText: null,
            mediaIds: [sectionMediaDoc],
            questionGroups: [
              makeGroup({ questions: [makeGroupQuestion({ mediaIds: [questionMediaDoc] })] }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithMedia);
    expect(candidate.sections[0].media).toHaveLength(1);
    expect(candidate.sections[0].media[0].url).toContain("audio/test.mp3");
    expect(candidate.sections[0].media[0].type).toBe("audio");
    expect(candidate.sections[0].questionGroups[0].questions[0].media).toHaveLength(1);
    expect(candidate.sections[0].questionGroups[0].questions[0].media[0].url).toContain(
      "images/diagram.png"
    );
    expect(candidate.sections[0].questionGroups[0].questions[0].media[0].type).toBe("image");
  });

  it("resolves a group-level image (config.imageMediaId) from the media url map", () => {
    const groupImageId = new mongoose.Types.ObjectId().toString();
    const examWithGroupImage = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Group image exam",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            instructions: "Look at the diagram",
            mediaIds: [],
            questionGroups: [
              makeGroup({
                groupType: "diagram_labelling",
                config: { imageMediaId: groupImageId },
              }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const urlMap = new Map([[groupImageId, "https://media.local/diagram.png"]]);
    const candidate = buildCandidateExam(examWithGroupImage, urlMap);
    const group = candidate.sections[0].questionGroups[0];

    expect(group.media).toHaveLength(1);
    expect(group.media[0]).toMatchObject({
      id: groupImageId,
      url: "https://media.local/diagram.png",
      type: "image",
    });
    expect(group.config.imageMediaId).toBe(groupImageId);
  });

  it("skips group-level images that cannot be resolved", () => {
    const examWithGroupImage = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Group image exam",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            mediaIds: [],
            questionGroups: [makeGroup({ config: { imageMediaId: "not-an-object-id" } })],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithGroupImage);
    expect(candidate.sections[0].questionGroups[0].media).toEqual([]);
  });
});

describe("collectExamMediaIds", () => {
  function examWithGroupConfig(config: Record<string, unknown>): IExam {
    return {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Collect",
        sections: [
          {
            skill: "listening",
            part: 2,
            title: "Part 2",
            mediaIds: [],
            questionGroups: [makeGroup({ config })],
          },
        ],
      }),
    } as unknown as IExam;
  }

  it("includes group-level config.imageMediaId references", () => {
    const groupImageId = new mongoose.Types.ObjectId().toString();

    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: groupImageId }))).toContain(
      groupImageId
    );
  });

  it("ignores malformed config.imageMediaId values", () => {
    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: "abc" }))).toEqual([]);
    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: 42 }))).toEqual([]);
  });
});

describe("question shuffle helpers", () => {
  it("is deterministic for the same seed and preserves all ids", () => {
    const ids = ["a", "b", "c", "d", "e"];

    const first = shuffleQuestionIds(ids, 42);
    const second = shuffleQuestionIds(ids, 42);

    expect(first).toEqual(second);
    expect([...first].sort()).toEqual([...ids].sort());
  });

  it("reorders candidate exam questions according to a stored order", () => {
    const exam: CandidateExam = {
      id: "exam-1",
      title: "Mock",
      kind: "mock",
      sections: [
        {
          id: "s1",
          skill: "reading",
          part: 1,
          title: "S1",
          instructions: null,
          passageText: null,
          transcript: null,
          mediaIds: [],
          media: [],
          questionGroups: [
            {
              id: "g1",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              media: [],
              questions: [
                { id: "q1", questionNumber: 1, prompt: "1", points: 1, mediaIds: [], media: [] },
                { id: "q2", questionNumber: 2, prompt: "2", points: 1, mediaIds: [], media: [] },
                { id: "q3", questionNumber: 3, prompt: "3", points: 1, mediaIds: [], media: [] },
              ],
            },
          ],
        },
      ],
    };

    expect(collectCandidateQuestionIds(exam)).toEqual(["q1", "q2", "q3"]);

    const reordered = applyQuestionOrder(exam, ["q3", "q1", "q2"]);
    expect(
      reordered.sections[0].questionGroups[0].questions.map((question) => question.id)
    ).toEqual(["q3", "q1", "q2"]);
    expect(applyQuestionOrder(exam, [])).toBe(exam);
  });

  it("reorders questions inside question groups but keeps group order stable (FIX-09)", () => {
    const exam: CandidateExam = {
      id: "exam-groups",
      title: "Grouped",
      kind: "mock",
      sections: [
        {
          id: "s1",
          skill: "reading",
          part: 1,
          title: "P1",
          instructions: null,
          passageText: null,
          transcript: null,
          mediaIds: [],
          media: [],
          questionGroups: [
            {
              id: "g1",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              media: [],
              questions: [
                { id: "a", questionNumber: 1, prompt: "", points: 1, mediaIds: [], media: [] },
                { id: "b", questionNumber: 2, prompt: "", points: 1, mediaIds: [], media: [] },
                { id: "c", questionNumber: 3, prompt: "", points: 1, mediaIds: [], media: [] },
              ],
            },
            {
              id: "g2",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              media: [],
              questions: [
                { id: "d", questionNumber: 4, prompt: "", points: 1, mediaIds: [], media: [] },
              ],
            },
          ],
        },
      ],
    };

    const reordered = applyQuestionOrder(exam, ["c", "b", "a", "d"]);
    const groups = reordered.sections[0].questionGroups;

    expect(groups.map((group) => group.id)).toEqual(["g1", "g2"]);
    expect(groups[0].questions.map((q) => q.id)).toEqual(["c", "b", "a"]);
    expect(groups[0].questions.map((q) => q.questionNumber)).toEqual([3, 2, 1]);
  });
});

describe("buildCandidateExam question-group safety (FIX-18)", () => {
  it("whitelists config and never leaks acceptedAnswers/explanation", () => {
    const examStub = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Grouped",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "P1",
            instructions: "Do this",
            passageText: null,
            mediaIds: [],
            questionGroups: [
              {
                _id: new mongoose.Types.ObjectId(),
                groupType: "summary_completion",
                instructions: "",
                config: {
                  options: [{ id: "A", text: "alpha" }],
                  foo: "unknown-key",
                  acceptedAnswers: ["config-leak"],
                },
                questions: [
                  {
                    _id: new mongoose.Types.ObjectId(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["secret-answer"],
                    points: 1,
                    explanation: "secret-explanation",
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examStub);
    const serialized = JSON.stringify(candidate);

    expect(serialized).not.toContain("secret-answer");
    expect(serialized).not.toContain("secret-explanation");
    expect(serialized).not.toContain("config-leak");
    expect(serialized).not.toContain("unknown-key");

    const config = candidate.sections[0].questionGroups[0].config;
    expect(config.options).toBeDefined();
    expect(config.foo).toBeUndefined();
    expect(config.acceptedAnswers).toBeUndefined();
  });
});

describe("stripGroupConfig whitelist (FIX-18)", () => {
  it("keeps only whitelisted display keys", () => {
    const result = stripGroupConfig({
      options: [{ id: "A", text: "a" }],
      maxWords: 3,
      foo: "bar",
    });

    expect(result.options).toBeDefined();
    expect(result.maxWords).toBe(3);
    expect(result.foo).toBeUndefined();
  });

  it("keeps allowChangeAnswer so the candidate UI can lock answers", () => {
    const result = stripGroupConfig({ allowChangeAnswer: false, secret: "x" });

    expect(result.allowChangeAnswer).toBe(false);
    expect(result.secret).toBeUndefined();
  });
});

describe("examMediaPresignTtl", () => {
  it("covers the attempt plus six hours of slack", () => {
    expect(examMediaPresignTtl(60)).toBe(60 * 60 + 6 * 3600);
  });

  it("stays valid for short practice attempts", () => {
    expect(examMediaPresignTtl(10)).toBe(10 * 60 + 6 * 3600);
  });
});

describe("loadPopulatedExam & presignMediaMap (BE-HIGH-05)", () => {
  it("populates question-level mediaIds with originalName via loadPopulatedExam & presignMediaMap", async () => {
    const examId = new mongoose.Types.ObjectId().toString();
    const qMediaId = new mongoose.Types.ObjectId();
    const qMediaDoc = {
      _id: qMediaId,
      key: "images/q-chart.png",
      type: "image" as const,
      originalName: "q-chart.png",
    };

    const populateMock = vi.fn().mockResolvedValue({
      _id: new mongoose.Types.ObjectId(examId),
      title: "Populated Exam",
      durationMinutes: 60,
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
              instructions: "Write",
              config: {},
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Prompt",
                  points: 1,
                  mediaIds: [qMediaDoc],
                },
              ],
            },
          ],
        },
      ],
    });
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: populateMock,
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([qMediaDoc]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/q-chart.png"
    );

    const populated = await loadPopulatedExam(examId);
    expect(populateMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { path: "sections.questionGroups.questions.mediaIds", model: "Media" },
      ])
    );
    const urlMap = await presignMediaMap(populated, 3600);
    const candidate = buildCandidateExam(populated, urlMap);
    expect(candidate.sections[0].questionGroups[0].questions[0].media).toEqual([
      {
        id: qMediaId.toString(),
        url: "https://cdn.example.com/presigned/q-chart.png",
        type: "image",
        originalName: "q-chart.png",
      },
    ]);
  });

  it("drops stale promptDoc on non-writing questions when plain-text prompt differs, while keeping writing and synced promptDoc", () => {
    const staleDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Paragraph 27" }] }],
    };
    const syncedDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Paragraph B" }] }],
    };
    const writingDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Original rich writing prompt" }] }],
    };

    const examStub = {
      _id: new mongoose.Types.ObjectId(),
      title: "Heading Sync Exam",
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 3,
          title: "Passage 3",
          mediaIds: [],
          questionGroups: [
            makeGroup({
              groupType: "matching_headings",
              questions: [
                makeGroupQuestion({
                  questionNumber: 27,
                  prompt: "Paragraph A",
                  promptDoc: staleDoc,
                }),
                makeGroupQuestion({
                  questionNumber: 28,
                  prompt: "Paragraph B",
                  promptDoc: syncedDoc,
                }),
              ],
            }),
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "writing",
          part: 1,
          title: "Task 1",
          mediaIds: [],
          questionGroups: [
            makeGroup({
              groupType: "writing_task_1",
              questions: [
                makeGroupQuestion({
                  questionNumber: 1,
                  prompt: "Edited summary",
                  promptDoc: writingDoc,
                }),
              ],
            }),
          ],
        },
      ],
    } as unknown as IExam;

    const candidate = buildCandidateExam(examStub);
    const readingQuestions = candidate.sections[0].questionGroups[0].questions;
    const writingQuestion = candidate.sections[1].questionGroups[0].questions[0];

    expect(readingQuestions[0].prompt).toBe("Paragraph A");
    expect(readingQuestions[0].promptDoc).toBeNull();
    expect(readingQuestions[1].prompt).toBe("Paragraph B");
    expect(readingQuestions[1].promptDoc).toEqual(syncedDoc);
    expect(writingQuestion.promptDoc).toEqual(writingDoc);
  });
});

describe("Phase 2 live privacy split (AG-07) & richMedia scoping", () => {
  it("collectExamMediaIds defaults to includePostSubmitContent=false and omits explanationDoc/solutionNotesDoc/solutionDocumentMediaId/vocab media", () => {
    const secInstrImg = new mongoose.Types.ObjectId().toString();
    const passageImg = new mongoose.Types.ObjectId().toString();
    const grpInstrImg = new mongoose.Types.ObjectId().toString();
    const tplImg = new mongoose.Types.ObjectId().toString();
    const promptImg = new mongoose.Types.ObjectId().toString();
    const expImg = new mongoose.Types.ObjectId().toString();
    const notesImg = new mongoose.Types.ObjectId().toString();
    const solDocId = new mongoose.Types.ObjectId().toString();
    const vocabAudioId = new mongoose.Types.ObjectId().toString();
    const vocabImgId = new mongoose.Types.ObjectId().toString();

    const examStub = {
      _id: new mongoose.Types.ObjectId(),
      title: "Privacy Split Exam",
      postSubmissionResources: {
        solutionDocumentMediaId: solDocId,
        solutionNotesDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: notesImg } }] },
        vocabularyItems: [
          {
            word: "ephemeral",
            meaning: "ngắn ngủi",
            audioMediaId: vocabAudioId,
            imageMediaId: vocabImgId,
          },
        ],
      },
      sections: [
        {
          skill: "reading",
          part: 1,
          title: "Passage 1",
          instructionsDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: secInstrImg } }] },
          passageDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: passageImg } }] },
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "note_completion",
              instructions: "Complete",
              instructionsDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: grpInstrImg } }] },
              config: {
                templateDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: tplImg } }] },
              },
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Q1",
                  promptDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: promptImg } }] },
                  explanationDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: expImg } }] },
                  acceptedAnswers: ["ans"],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;

    const liveIds = collectExamMediaIds(examStub);
    expect(liveIds).toContain(secInstrImg);
    expect(liveIds).toContain(passageImg);
    expect(liveIds).toContain(grpInstrImg);
    expect(liveIds).toContain(tplImg);
    expect(liveIds).toContain(promptImg);
    expect(liveIds).not.toContain(expImg);
    expect(liveIds).not.toContain(notesImg);
    expect(liveIds).not.toContain(solDocId);
    expect(liveIds).not.toContain(vocabAudioId);
    expect(liveIds).not.toContain(vocabImgId);

    const postSubmitIds = collectExamMediaIds(examStub, { includePostSubmitContent: true });
    expect(postSubmitIds).toContain(expImg);
    expect(postSubmitIds).toContain(notesImg);
    expect(postSubmitIds).toContain(solDocId);
    expect(postSubmitIds).toContain(vocabAudioId);
    expect(postSubmitIds).toContain(vocabImgId);

    // buildCandidateExam must attach richMedia ONLY for candidate-visible docs
    const fullUrlMap = new Map<string, string>([
      [passageImg, "https://cdn.example.com/passage.png"],
      [promptImg, "https://cdn.example.com/prompt.png"],
      [expImg, "https://cdn.example.com/secret-exp.png"],
      [notesImg, "https://cdn.example.com/secret-notes.png"],
    ]);
    const candidate = buildCandidateExam(examStub, fullUrlMap);
    expect(candidate.richMedia).toEqual({
      [passageImg]: "https://cdn.example.com/passage.png",
      [promptImg]: "https://cdn.example.com/prompt.png",
    });
    expect(JSON.stringify(candidate)).not.toContain("secret-exp");
    expect(JSON.stringify(candidate)).not.toContain("secret-notes");
    expect(JSON.stringify(candidate)).not.toContain("explanationDoc");
  });
});
