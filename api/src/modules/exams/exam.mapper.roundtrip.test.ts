import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError } from "../../common/errors/AppError.js";
import * as minioConfig from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { MediaModel } from "../media/media.model.js";
import {
  collectExamReferencedMediaIds,
  examContentSignature,
  mapSections,
} from "./exam.mapper.js";
import { ExamModel, type IExam, type IExamSection } from "./exam.model.js";
import { clone as cloneExam } from "./exam-lifecycle.service.js";
import { create, getById, update, updateLesson, updateMetadata, updateResources } from "./exam.service.js";
import type { ExamDetail } from "./exam.types.js";
import {
  CreateExamSchema,
  UpdateExamLessonSchema,
  UpdateExamMetadataSchema,
  UpdateExamSchema,
} from "./exam.validation.js";

const oid = () => new mongoose.Types.ObjectId();

afterEach(() => {
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

describe("mapSections audioIntroEndSeconds preservation & examContentSignature", () => {
  it("preserves audioIntroEndSeconds from previousSections when omitted, updates on number, and clears on null", () => {
    const sec1Id = oid();
    const sec2Id = oid();

    const previousSections = [
      {
        _id: sec1Id,
        skill: "listening",
        part: 1,
        title: "Part 1",
        audioIntroEndSeconds: 18.5,
        mediaIds: [],
        questionGroups: [],
      },
      {
        _id: sec2Id,
        skill: "listening",
        part: 2,
        title: "Part 2",
        audioIntroEndSeconds: 25,
        mediaIds: [],
        questionGroups: [],
      },
    ] as unknown as IExamSection[];

    const mapped = mapSections(
      [
        {
          _id: sec1Id.toString(),
          skill: "listening",
          part: 1,
          title: "Part 1",
          questionGroups: [],
        },
        {
          _id: sec2Id.toString(),
          skill: "listening",
          part: 2,
          title: "Part 2",
          audioIntroEndSeconds: null,
          questionGroups: [],
        },
      ],
      previousSections
    );

    expect(mapped[0].audioIntroEndSeconds).toBe(18.5);
    expect(mapped[1].audioIntroEndSeconds).toBeUndefined();

    const updated = mapSections(
      [
        {
          _id: sec1Id.toString(),
          skill: "listening",
          part: 1,
          title: "Part 1",
          audioIntroEndSeconds: 30,
          questionGroups: [],
        },
      ],
      previousSections
    );
    expect(updated[0].audioIntroEndSeconds).toBe(30);
  });

  it("does not change examContentSignature when audioIntroEndSeconds changes", () => {
    const secId = oid();
    const baseSections = [
      {
        _id: secId,
        skill: "listening",
        part: 1,
        title: "Part 1",
        mediaIds: [],
        questionGroups: [],
      },
    ] as unknown as IExamSection[];

    const sigBefore = examContentSignature(baseSections);
    const sigAfter = examContentSignature([
      { ...baseSections[0], audioIntroEndSeconds: 22 } as IExamSection,
    ]);

    expect(sigAfter).toBe(sigBefore);
  });
});

describe("collectExamReferencedMediaIds with lessonContent", () => {
  it("collects all mediaIds across preVocabulary, warmupGroups, imageMatching, miniReading, exerciseGroups, and summaryWriting", () => {
    const introDocImg = oid();
    const introImage = oid();
    const cardAudio = oid();
    const cardImg = oid();
    const warmupImg = oid();
    const warmupQImg = oid();
    const matchImg = oid();
    const miniDocImg = oid();
    const miniGroupImg = oid();
    const exerciseDocImg = oid();
    const summaryDocImg = oid();

    const ids = collectExamReferencedMediaIds({
      sections: [],
      lessonContent: {
        preVocabulary: {
          introDoc: {
            type: "doc",
            content: [{ type: "image", attrs: { mediaId: introDocImg.toString() } }],
          },
          introImageMediaId: introImage,
          cards: [
            {
              word: "resilient",
              meaning: "kiên cường",
              audioMediaId: cardAudio,
              imageMediaId: cardImg,
            },
          ],
          warmupGroups: [
            {
              _id: oid(),
              groupType: "multiple_choice_single",
              instructions: "",
              config: { imageMediaId: warmupImg.toString() },
              questions: [
                {
                  _id: oid(),
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["A"],
                  points: 1,
                  mediaIds: [warmupQImg],
                },
              ],
            },
          ],
        },
        postVocabulary: {
          imageMatching: {
            showWordBank: true,
            items: [
              {
                _id: oid(),
                imageMediaId: matchImg,
                acceptedAnswers: ["resilient"],
              },
            ],
          },
          miniReading: {
            passageDoc: {
              type: "doc",
              content: [{ type: "image", attrs: { mediaId: miniDocImg.toString() } }],
            },
            questionGroups: [
              {
                _id: oid(),
                groupType: "short_answer",
                instructions: "",
                config: { imageMediaId: miniGroupImg.toString() },
                questions: [
                  {
                    _id: oid(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["yes"],
                    points: 1,
                  },
                ],
              },
            ],
          },
          exerciseGroups: [
            {
              _id: oid(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: oid(),
                  questionNumber: 1,
                  prompt: "Q1",
                  promptDoc: {
                    type: "doc",
                    content: [{ type: "image", attrs: { mediaId: exerciseDocImg.toString() } }],
                  },
                  acceptedAnswers: ["ok"],
                  points: 1,
                },
              ],
            },
          ],
          summaryWriting: {
            promptDoc: {
              type: "doc",
              content: [{ type: "image", attrs: { mediaId: summaryDocImg.toString() } }],
            },
            promptText: "Summarize",
            minWords: 100,
            maxWords: 120,
            outlineHints: [],
            targetCardIds: [],
          },
        },
      },
    });

    expect(ids.sort()).toEqual(
      [
        introDocImg,
        introImage,
        cardAudio,
        cardImg,
        warmupImg,
        warmupQImg,
        matchImg,
        miniDocImg,
        miniGroupImg,
        exerciseDocImg,
        summaryDocImg,
      ]
        .map(String)
        .sort()
    );
  });
});

describe("updateLesson & round-trip with update(), updateResources(), and getById()", () => {
  function makeStoredExam(overrides: Partial<IExam> = {}) {
    const teacherId = oid();
    const examId = oid();
    const listeningSectionId = oid();
    const readingSectionId = oid();
    const qId = oid();

    const exam: Record<string, unknown> = {
      _id: examId,
      title: "Practice Listening & Reading",
      kind: "practice",
      scoringMode: "raw",
      status: "published",
      durationMinutes: 40,
      contentRevision: 3,
      createdBy: teacherId,
      sections: [
        {
          _id: listeningSectionId,
          skill: "listening",
          part: 1,
          title: "Part 1",
          mediaIds: [oid()],
          questionGroups: [
            {
              _id: oid(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["answer"],
                  points: 1,
                  explanation: "Look at line 1",
                  mediaIds: [],
                },
              ],
            },
          ],
        },
        {
          _id: readingSectionId,
          skill: "reading",
          part: 1,
          title: "Passage 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: oid(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: oid(),
                  questionNumber: 2,
                  prompt: "Q2",
                  acceptedAnswers: ["yes"],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return { ...this };
      },
      save: vi.fn().mockImplementation(async () => exam),
      ...overrides,
    };

    return { exam, teacherId, examId, listeningSectionId, readingSectionId };
  }

  it("rejects mock exams with 400 LESSON_STEP_UNAVAILABLE", async () => {
    const { exam, teacherId, examId } = makeStoredExam({ kind: "mock", scoringMode: "band" });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(exam as never);

    await expect(
      updateLesson(examId.toString(), teacherId.toString(), "teacher", {
        practiceFlow: { swapStep3And4: true },
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "LESSON_STEP_UNAVAILABLE",
    });
  });

  it("rejects audioIntroBySection with unknown sectionId and dictation with non-listening sectionId", async () => {
    const { exam, teacherId, examId, readingSectionId } = makeStoredExam();
    vi.spyOn(ExamModel, "findById").mockResolvedValue(exam as never);

    await expect(
      updateLesson(examId.toString(), teacherId.toString(), "teacher", {
        audioIntroBySection: [{ sectionId: oid().toString(), seconds: 10 }],
      })
    ).rejects.toBeInstanceOf(BadRequestError);

    await expect(
      updateLesson(examId.toString(), teacherId.toString(), "teacher", {
        lessonContent: {
          dictation: {
            segments: [
              {
                sectionId: readingSectionId.toString(),
                order: 1,
                startSec: 0,
                endSec: 5,
                clozeText: "Hello {{b1}}",
                blanks: [{ key: "b1", acceptedAnswers: ["world"] }],
              },
            ],
          },
        },
      })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it("preserves subdocument _ids, auto-filters stale targetCardIds, updates richMediaIds, keeps contentRevision unchanged, and preserves audioIntroEndSeconds across PUT update()", async () => {
    const { exam, teacherId, examId, listeningSectionId } = makeStoredExam();
    const cardId = oid();
    const staleCardId = oid();
    const segId = oid();
    const matchId = oid();
    const warmupGroupId = oid();
    const warmupQId = oid();
    const miniGroupId = oid();
    const miniQId = oid();
    const exGroupId = oid();
    const exQId = oid();
    const cardAudioId = oid();
    const cardImgId = oid();
    const introImgId = oid();
    const matchImgId = oid();

    vi.spyOn(ExamModel, "findById").mockResolvedValue(exam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValue({ _id: oid() } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(1 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(MediaModel, "exists").mockResolvedValue({ _id: oid() } as never);
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: introImgId, key: "uploads/image/intro.png", type: "image", originalName: "intro.png" },
        { _id: cardAudioId, key: "uploads/audio/card.mp3", type: "audio", originalName: "card.mp3" },
        { _id: cardImgId, key: "uploads/image/card.png", type: "image", originalName: "card.png" },
        { _id: matchImgId, key: "uploads/image/match.png", type: "image", originalName: "match.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );

    const lessonResult = await updateLesson(
      examId.toString(),
      teacherId.toString(),
      "teacher",
      {
        audioIntroBySection: [{ sectionId: listeningSectionId.toString(), seconds: 16 }],
        practiceFlow: { swapStep3And4: true, listeningIntroEndSeconds: 12 },
        lessonContent: {
          preVocabulary: {
            introText: "Listen carefully",
            introImageMediaId: introImgId.toString(),
            cards: [
              {
                _id: cardId.toString(),
                word: "campus",
                meaning: "khuôn viên",
                audioMediaId: cardAudioId.toString(),
                imageMediaId: cardImgId.toString(),
              },
            ],
            warmupGroups: [
              {
                _id: warmupGroupId.toString(),
                groupType: "multiple_choice_single",
                instructions: "Pick",
                config: {},
                questions: [
                  {
                    _id: warmupQId.toString(),
                    questionNumber: 1,
                    prompt: "Warmup Q",
                    acceptedAnswers: ["A"],
                    points: 1,
                  },
                ],
              },
            ],
          },
          dictation: {
            segments: [
              {
                _id: segId.toString(),
                sectionId: listeningSectionId.toString(),
                order: 1,
                startSec: 16,
                endSec: 24,
                clozeText: "Welcome to {{b1}}.",
                blanks: [{ key: "b1", acceptedAnswers: ["campus"] }],
              },
            ],
          },
          postVocabulary: {
            imageMatching: {
              showWordBank: true,
              items: [
                {
                  _id: matchId.toString(),
                  cardId: cardId.toString(),
                  imageMediaId: matchImgId.toString(),
                  acceptedAnswers: ["campus"],
                },
              ],
            },
            miniReading: {
              passageText: "Mini passage",
              questionGroups: [
                {
                  _id: miniGroupId.toString(),
                  groupType: "short_answer",
                  instructions: "Answer",
                  config: {},
                  questions: [
                    {
                      _id: miniQId.toString(),
                      questionNumber: 1,
                      prompt: "Mini Q",
                      acceptedAnswers: ["yes"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
            exerciseGroups: [
              {
                _id: exGroupId.toString(),
                groupType: "short_answer",
                instructions: "Fill",
                config: {},
                questions: [
                  {
                    _id: exQId.toString(),
                    questionNumber: 1,
                    prompt: "Ex Q",
                    acceptedAnswers: ["campus"],
                    points: 1,
                  },
                ],
              },
            ],
            summaryWriting: {
              promptText: "Summarize",
              minWords: 100,
              maxWords: 120,
              outlineHints: ["Hint 1"],
              targetCardIds: [cardId.toString(), staleCardId.toString()],
            },
          },
        },
      }
    );

    expect(exam.contentRevision).toBe(3);
    expect(lessonResult.audioIntroBySection).toEqual([
      { sectionId: listeningSectionId.toString(), seconds: 16 },
    ]);
    expect(lessonResult.steps).toEqual([
      "pre_vocabulary",
      "attempt",
      "resources",
      "dictation",
      "post_vocabulary",
    ]);

    const lc = exam.lessonContent as NonNullable<IExam["lessonContent"]>;
    expect(lc.preVocabulary?.cards[0]?._id?.toString()).toBe(cardId.toString());
    expect(lc.preVocabulary?.warmupGroups?.[0]?._id?.toString()).toBe(warmupGroupId.toString());
    expect(lc.preVocabulary?.warmupGroups?.[0]?.questions[0]?._id?.toString()).toBe(
      warmupQId.toString()
    );
    expect(lc.dictation?.segments[0]?._id?.toString()).toBe(segId.toString());
    expect(lc.postVocabulary?.imageMatching?.items[0]?._id?.toString()).toBe(matchId.toString());
    expect(lc.postVocabulary?.miniReading?.questionGroups[0]?.questions[0]?._id?.toString()).toBe(
      miniQId.toString()
    );
    expect(lc.postVocabulary?.exerciseGroups?.[0]?.questions[0]?._id?.toString()).toBe(
      exQId.toString()
    );
    expect(
      lc.postVocabulary?.summaryWriting?.targetCardIds.map(String)
    ).toEqual([cardId.toString()]);
    expect((exam.richMediaIds as mongoose.Types.ObjectId[]).map(String)).toEqual(
      expect.arrayContaining([
        introImgId.toString(),
        cardAudioId.toString(),
        cardImgId.toString(),
        matchImgId.toString(),
      ])
    );

    // updateLesson() response itself preserves _ids and includes presigned preview URLs
    expect(lessonResult.lessonContent?.preVocabulary?.introImageUrl).toBe(
      "https://cdn.example.com/uploads/image/intro.png"
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?._id?.toString()).toBe(
      cardId.toString()
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?.audioUrl).toBe(
      "https://cdn.example.com/uploads/audio/card.mp3"
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?.imageUrl).toBe(
      "https://cdn.example.com/uploads/image/card.png"
    );
    expect(
      lessonResult.lessonContent?.postVocabulary?.imageMatching?.items[0]?._id?.toString()
    ).toBe(matchId.toString());
    expect(
      lessonResult.lessonContent?.postVocabulary?.imageMatching?.items[0]?.imageUrl
    ).toBe("https://cdn.example.com/uploads/image/match.png");

    // getById returns audioIntroEndSeconds, practiceFlow, and lessonContent
    vi.spyOn(ExamModel, "findById").mockImplementationOnce(() => ({
      populate: vi.fn().mockResolvedValue(exam),
    }) as never);
    const detail = (await getById(examId.toString(), teacherId.toString(), "teacher")) as ExamDetail;
    expect(detail.sections[0].audioIntroEndSeconds).toBe(16);
    expect(detail.practiceFlow).toEqual({ swapStep3And4: true, listeningIntroEndSeconds: 12 });
    expect(detail.lessonContent?.preVocabulary?.cards[0]?.audioUrl).toBe(
      "https://cdn.example.com/uploads/audio/card.mp3"
    );
    expect(detail.lessonContent?.postVocabulary?.imageMatching?.items[0]?.imageUrl).toBe(
      "https://cdn.example.com/uploads/image/match.png"
    );

    // Builder PUT update() omitting audioIntroEndSeconds MUST preserve 16 and keep richMediaIds + contentRevision
    const existingSections = exam.sections as IExamSection[];
    await update(
      examId.toString(),
      {
        sections: existingSections.map((s) => ({
          _id: s._id.toString(),
          skill: s.skill,
          part: s.part,
          title: s.title,
          mediaIds: (s.mediaIds ?? []).map(String),
          questionGroups: s.questionGroups.map((g) => ({
            _id: g._id.toString(),
            groupType: g.groupType,
            instructions: g.instructions,
            config: g.config,
            questions: g.questions.map((q) => ({
              _id: q._id.toString(),
              questionNumber: q.questionNumber,
              prompt: q.prompt,
              acceptedAnswers: q.acceptedAnswers,
              points: q.points,
              explanation: q.explanation,
              mediaIds: (q.mediaIds ?? []).map(String),
            })),
          })),
        })),
      } as never,
      teacherId.toString(),
      "teacher"
    );

    expect((exam.sections as IExamSection[])[0].audioIntroEndSeconds).toBe(16);
    expect(exam.contentRevision).toBe(3);
    expect((exam.richMediaIds as mongoose.Types.ObjectId[]).map(String)).toEqual(
      expect.arrayContaining([
        introImgId.toString(),
        cardAudioId.toString(),
        cardImgId.toString(),
        matchImgId.toString(),
      ])
    );

    // updateLesson() response itself preserves _ids and includes presigned preview URLs
    expect(lessonResult.lessonContent?.preVocabulary?.introImageUrl).toBe(
      "https://cdn.example.com/uploads/image/intro.png"
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?._id?.toString()).toBe(
      cardId.toString()
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?.audioUrl).toBe(
      "https://cdn.example.com/uploads/audio/card.mp3"
    );
    expect(lessonResult.lessonContent?.preVocabulary?.cards[0]?.imageUrl).toBe(
      "https://cdn.example.com/uploads/image/card.png"
    );
    expect(
      lessonResult.lessonContent?.postVocabulary?.imageMatching?.items[0]?._id?.toString()
    ).toBe(matchId.toString());
    expect(
      lessonResult.lessonContent?.postVocabulary?.imageMatching?.items[0]?.imageUrl
    ).toBe("https://cdn.example.com/uploads/image/match.png");

    // updateResources() keeps lessonContent richMediaIds intact and preserves vocabularyItems._id
    const resCardId = oid();
    const resAudioId = oid();
    const resResult = await updateResources(
      examId.toString(),
      {
        vocabularyItems: [
          {
            _id: resCardId.toString(),
            word: "syllabus",
            meaning: "giáo trình",
            partOfSpeech: "noun",
            audioMediaId: resAudioId.toString(),
          },
        ],
      } as never,
      teacherId.toString(),
      "teacher"
    );
    expect(resResult?.vocabularyItems?.[0]?._id?.toString()).toBe(resCardId.toString());
    expect((exam.richMediaIds as mongoose.Types.ObjectId[]).map(String)).toEqual(
      expect.arrayContaining([cardAudioId.toString(), matchImgId.toString(), resAudioId.toString()])
    );
  });
});

describe("Phase 5 Writing Round-Trip (writingDiscipline, lessonContent.writingSupport, sample fields)", () => {
  it("validates and round-trips writingDiscipline across create, updateMetadata, and getById", async () => {
    const teacherId = oid();
    const examId = oid();
    const sampleImgId = oid();
    const sampleDocImgId = oid();

    const parsedCreate = CreateExamSchema.safeParse({
      body: {
        title: "Writing Task 1 Rare Practice",
        kind: "practice",
        writingDiscipline: { blockClipboard: true, timeLimitMinutes: 25 },
        sections: [
          {
            skill: "writing",
            part: 1,
            questionGroups: [
              {
                groupType: "writing_task_1",
                config: {
                  writingTaskType: "rare",
                  minWords: 150,
                  sampleVisibility: "during_practice",
                  sampleAnswerImageMediaId: sampleImgId.toString(),
                  sampleAnswerDoc: {
                    type: "doc",
                    content: [
                      { type: "paragraph", content: [{ type: "text", text: "Model answer" }] },
                      { type: "image", attrs: { mediaId: sampleDocImgId.toString() } },
                    ],
                  },
                },
                questions: [{ questionNumber: 1, prompt: "Describe the diagram." }],
              },
            ],
          },
        ],
      },
    });
    expect(parsedCreate.success).toBe(true);

    let storedExam: Record<string, unknown> = {};
    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      storedExam = {
        _id: examId,
        ...(doc as Record<string, unknown>),
        toObject() {
          return { ...this };
        },
        save: vi.fn().mockImplementation(async () => storedExam),
      };
      return Promise.resolve(storedExam) as never;
    });

    const summary = await create(
      (parsedCreate.success ? parsedCreate.data.body : {}) as never,
      teacherId.toString()
    );
    expect((summary as unknown as { writingDiscipline?: unknown }).writingDiscipline).toEqual({
      blockClipboard: true,
      timeLimitMinutes: 25,
    });

    expect(
      collectExamReferencedMediaIds(storedExam as Partial<IExam>)
    ).toEqual(expect.arrayContaining([sampleImgId.toString(), sampleDocImgId.toString()]));

    // Update writingDiscipline via updateMetadata
    const parsedMeta = UpdateExamMetadataSchema.safeParse({
      params: { id: examId.toString() },
      body: { writingDiscipline: { blockClipboard: false, timeLimitMinutes: 40 } },
    });
    expect(parsedMeta.success).toBe(true);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await updateMetadata(
      examId.toString(),
      (parsedMeta.success ? parsedMeta.data.body : {}) as never,
      teacherId.toString(),
      "teacher"
    );
    expect((storedExam as { writingDiscipline?: unknown }).writingDiscipline).toEqual({
      blockClipboard: false,
      timeLimitMinutes: 40,
    });

    // Update writingSupport via updateLesson on Writing practice exam without bumping contentRevision
    const collocationId = oid();
    const parsedLesson = UpdateExamLessonSchema.safeParse({
      params: { id: examId.toString() },
      body: {
        lessonContent: {
          writingSupport: {
            collocations: [
              {
                _id: collocationId.toString(),
                phrase: "witness a sharp rise",
                meaningVi: "chứng kiến sự tăng mạnh",
                example: "The chart witnessed a sharp rise in 2020.",
                topic: "Trends",
              },
            ],
            outlineTips: {
              task1: ["Paraphrase the prompt in sentence 1"],
              task2: ["State your position clearly"],
            },
          },
        },
      },
    });
    expect(parsedLesson.success).toBe(true);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    const lessonResult = await updateLesson(
      examId.toString(),
      teacherId.toString(),
      "teacher",
      (parsedLesson.success ? parsedLesson.data.body : {}) as never
    );

    expect((storedExam as { contentRevision?: number }).contentRevision ?? 0).toBe(0);
    expect(lessonResult.steps).toEqual(["attempt"]);
    expect(
      (lessonResult.lessonContent as { writingSupport?: { collocations: Array<{ _id?: unknown; phrase: string }>; outlineTips?: { task1?: string[]; task2?: string[] } } })
        ?.writingSupport?.collocations[0]?._id?.toString()
    ).toBe(collocationId.toString());
    expect(
      (lessonResult.lessonContent as { writingSupport?: { outlineTips?: { task1?: string[]; task2?: string[] } } })
        ?.writingSupport?.outlineTips
    ).toEqual({
      task1: ["Paraphrase the prompt in sentence 1"],
      task2: ["State your position clearly"],
    });

    // Verify getById returns writingDiscipline, writingSupport, and sample fields
    vi.spyOn(ExamModel, "findById").mockImplementationOnce(() => ({
      populate: vi.fn().mockResolvedValue(storedExam),
    }) as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(MediaModel, "exists").mockResolvedValue({ _id: oid() } as never);
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: sampleImgId, key: "uploads/image/sample.png", type: "image", originalName: "sample.png" },
        { _id: sampleDocImgId, key: "uploads/image/doc.png", type: "image", originalName: "doc.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );

    const detail = (await getById(examId.toString(), teacherId.toString(), "teacher")) as ExamDetail;
    expect((detail as unknown as { writingDiscipline?: unknown }).writingDiscipline).toEqual({
      blockClipboard: false,
      timeLimitMinutes: 40,
    });
    expect(
      (detail.lessonContent as { writingSupport?: { collocations: Array<{ phrase: string }> } })
        ?.writingSupport?.collocations[0]?.phrase
    ).toBe("witness a sharp rise");
    expect(detail.sections[0]?.questionGroups[0]?.config?.sampleVisibility).toBe("during_practice");

    // Verify UpdateExamSchema rejects invalid timeLimitMinutes (< 5 or > 120)
    expect(
      UpdateExamSchema.safeParse({
        params: { id: examId.toString() },
        body: { writingDiscipline: { timeLimitMinutes: 4 } },
      }).success
    ).toBe(false);
    expect(
      UpdateExamSchema.safeParse({
        params: { id: examId.toString() },
        body: { writingDiscipline: { timeLimitMinutes: 121 } },
      }).success
    ).toBe(false);
  });

  it("presigns sampleAnswerImageMediaId (config.sampleAnswerImageUrl + richMedia) and sampleAnswerDoc images for teacher getById even when sampleVisibility is 'hidden', while masking for students", async () => {
    const teacherId = oid();
    const studentId = oid();
    const examId = oid();
    const sampleImgId = oid();
    const sampleDocImgId = oid();

    const hiddenSampleExam: Record<string, unknown> = {
      _id: examId,
      title: "Hidden Sample Writing",
      kind: "practice",
      scoringMode: "raw",
      status: "published",
      durationMinutes: 30,
      contentRevision: 1,
      createdBy: teacherId,
      sections: [
        {
          _id: oid(),
          skill: "writing",
          part: 1,
          title: "Task 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: oid(),
              groupType: "writing_task_1",
              instructions: "",
              config: {
                writingTaskType: "rare",
                minWords: 150,
                sampleVisibility: "hidden",
                sampleAnswer: "Secret sample",
                sampleAnswerImageMediaId: sampleImgId.toString(),
                sampleAnswerDoc: {
                  type: "doc",
                  content: [
                    { type: "paragraph", content: [{ type: "text", text: "Model" }] },
                    { type: "image", attrs: { mediaId: sampleDocImgId.toString() } },
                  ],
                },
              },
              questions: [
                {
                  _id: oid(),
                  questionNumber: 1,
                  prompt: "Describe the chart.",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return { ...this };
      },
    };

    vi.spyOn(ExamModel, "findById").mockImplementation(() => ({
      populate: vi.fn().mockResolvedValue(hiddenSampleExam),
    }) as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(MediaModel, "exists").mockResolvedValue({ _id: oid() } as never);
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: sampleImgId, key: "uploads/image/hidden-sample.png", type: "image", originalName: "hidden-sample.png" },
        { _id: sampleDocImgId, key: "uploads/image/hidden-doc.png", type: "image", originalName: "hidden-doc.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );

    const teacherDetail = (await getById(examId.toString(), teacherId.toString(), "teacher")) as ExamDetail;
    const teacherConfig = teacherDetail.sections[0]?.questionGroups[0]?.config as Record<string, unknown>;
    expect(teacherConfig.sampleAnswerImageUrl).toBe(
      "https://cdn.example.com/uploads/image/hidden-sample.png"
    );
    expect(teacherDetail.richMedia?.[sampleImgId.toString()]).toBe(
      "https://cdn.example.com/uploads/image/hidden-sample.png"
    );
    expect(teacherDetail.richMedia?.[sampleDocImgId.toString()]).toBe(
      "https://cdn.example.com/uploads/image/hidden-doc.png"
    );
    // Original doc config should not be mutated in place
    const rawConfig = (hiddenSampleExam.sections as Array<{ questionGroups: Array<{ config: Record<string, unknown> }> }>)[0]
      .questionGroups[0].config;
    expect(rawConfig.sampleAnswerImageUrl).toBeUndefined();

    // Student candidate masking remains unaffected for sampleVisibility === "hidden"
    const studentDetail = await getById(examId.toString(), studentId.toString(), "student");
    const studentGroup = studentDetail.sections[0]?.questionGroups[0];
    expect(studentGroup?.config?.sampleAnswer).toBeUndefined();
    expect(studentGroup?.config?.sampleAnswerDoc).toBeUndefined();
    expect(studentGroup?.config?.sampleAnswerImageMediaId).toBeUndefined();
    expect(studentGroup?.config?.sampleAnswerImageUrl).toBeUndefined();
    expect((studentDetail as { richMedia?: Record<string, string> }).richMedia?.[sampleDocImgId.toString()]).toBeUndefined();
  });

  it("#11.7 roundtrip create -> getById -> update (omitting optional metadata) -> clone -> getById preserves topicTags, purpose, discussionEnabled, writingDiscipline, practiceFlow, lessonContent with fresh sub-array _ids and richMediaIds", async () => {
    const teacherId = oid();
    const introImgId = oid();
    const cardImgId = oid();
    const matchImgId = oid();
    const origCardId = oid();
    const origSegId = oid();
    const origColId = oid();
    const origListeningSecId = oid();

    const storedExams = new Map<string, Record<string, unknown>>();

    vi.spyOn(ExamModel, "create").mockImplementation((async (doc: Record<string, unknown>) => {
      const id = oid();
      const withIds: Record<string, unknown> = {
        ...doc,
        _id: id,
        status: doc.status ?? "draft",
        contentRevision: 0,
        sections: ((doc.sections as Array<Record<string, unknown>>) ?? []).map((sec) => ({
          _id: sec._id ?? origListeningSecId,
          ...sec,
          questionGroups: ((sec.questionGroups as Array<Record<string, unknown>>) ?? []).map((g) => ({
            _id: g._id ?? oid(),
            ...g,
            questions: ((g.questions as Array<Record<string, unknown>>) ?? []).map((q) => ({
              _id: q._id ?? oid(),
              ...q,
            })),
          })),
        })),
        createdAt: new Date(),
        updatedAt: new Date(),
        toObject() {
          return { ...this };
        },
        save: vi.fn().mockResolvedValue(undefined),
      };
      storedExams.set(id.toString(), withIds);
      return withIds as never;
    }) as never);

    vi.spyOn(ExamModel, "findById").mockImplementation(((id: string) => {
      const doc = storedExams.get(String(id)) ?? null;
      return {
        populate: vi.fn().mockResolvedValue(doc),
        then: (resolve: (v: unknown) => void) => resolve(doc),
      } as never;
    }) as never);

    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(MediaModel, "exists").mockResolvedValue({ _id: oid() } as never);
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: introImgId, key: "uploads/image/intro.png", type: "image", originalName: "intro.png" },
        { _id: cardImgId, key: "uploads/image/card.png", type: "image", originalName: "card.png" },
        { _id: matchImgId, key: "uploads/image/match.png", type: "image", originalName: "match.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );

    const parsedCreate = CreateExamSchema.safeParse({
      body: {
        title: "Full Roundtrip Practice",
        kind: "practice",
        purpose: "standard",
        discussionEnabled: false,
        topicTags: ["environment", "education"],
        writingDiscipline: { blockClipboard: true, timeLimitMinutes: 35 },
        durationMinutes: 35,
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Part 1",
            audioIntroEndSeconds: 12,
            questionGroups: [
              {
                groupType: "short_answer",
                instructions: "Answer in one word",
                config: { maxWords: 1 },
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "What is the topic?",
                    acceptedAnswers: ["climate"],
                    points: 1,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(parsedCreate.success).toBe(true);
    if (!parsedCreate.success) return;

    const created = await create(parsedCreate.data.body, teacherId.toString());

    // Attach practiceFlow + full lessonContent via updateLesson
    await updateLesson(created.id, teacherId.toString(), "teacher", {
      practiceFlow: { swapStep3And4: true, listeningIntroEndSeconds: 14 },
      lessonContent: {
        preVocabulary: {
          introText: "Lead-in intro",
          introImageMediaId: introImgId.toString(),
          cards: [
            {
              _id: origCardId.toString(),
              word: "sustainable",
              meaning: "bền vững",
              imageMediaId: cardImgId.toString(),
            },
          ],
        },
        dictation: {
          segments: [
            {
              _id: origSegId.toString(),
              sectionId: origListeningSecId.toString(),
              order: 0,
              startSec: 12,
              endSec: 20,
              clozeText: "We need {{1}} growth.",
              blanks: [{ key: "1", acceptedAnswers: ["sustainable"] }],
            },
          ],
        },
        postVocabulary: {
          imageMatching: {
            showWordBank: true,
            items: [
              {
                _id: oid().toString(),
                cardId: origCardId.toString(),
                imageMediaId: matchImgId.toString(),
                acceptedAnswers: ["sustainable"],
              },
            ],
          },
          summaryWriting: {
            promptText: "Summarize",
            minWords: 80,
            maxWords: 120,
            outlineHints: ["Mention sustainability"],
            targetCardIds: [origCardId.toString()],
          },
        },
        writingSupport: {
          collocations: [
            {
              _id: origColId.toString(),
              phrase: "sustainable development",
              meaningVi: "phát triển bền vững",
            },
          ],
          outlineTips: { task2: ["State thesis clearly"] },
        },
      },
    } as never);

    // PUT update omitting optional metadata (topicTags, discussionEnabled, writingDiscipline, practiceFlow, lessonContent)
    await update(
      created.id,
      { title: "Full Roundtrip Practice Updated" },
      teacherId.toString(),
      "teacher"
    );

    const afterUpdate = (await getById(created.id, teacherId.toString(), "teacher")) as ExamDetail;
    expect(afterUpdate.topicTags).toEqual(["environment", "education"]);
    expect(afterUpdate.purpose).toBe("standard");
    expect(afterUpdate.discussionEnabled).toBe(false);
    expect(afterUpdate.writingDiscipline).toEqual({ blockClipboard: true, timeLimitMinutes: 35 });
    expect(afterUpdate.practiceFlow).toEqual({ swapStep3And4: true, listeningIntroEndSeconds: 14 });
    expect(afterUpdate.lessonContent?.preVocabulary?.cards[0]?.word).toBe("sustainable");

    // Clone exam -> fresh _ids for sub-arrays, remapped sectionId & cardId/targetCardIds, richMediaIds populated
    const clonedMeta = await cloneExam(created.id, teacherId.toString(), "teacher");
    const clonedRaw = storedExams.get(clonedMeta.id) as {
      richMediaIds?: mongoose.Types.ObjectId[];
      sections?: Array<{ _id: mongoose.Types.ObjectId }>;
    };
    const clonedRichIds = (clonedRaw.richMediaIds ?? []).map((m) => m.toString());
    expect(clonedRichIds).toContain(introImgId.toString());
    expect(clonedRichIds).toContain(cardImgId.toString());
    expect(clonedRichIds).toContain(matchImgId.toString());

    const clonedDetail = (await getById(clonedMeta.id, teacherId.toString(), "teacher")) as ExamDetail;
    expect(clonedDetail.topicTags).toEqual(["environment", "education"]);
    expect(clonedDetail.purpose).toBe("standard");
    expect(clonedDetail.discussionEnabled).toBe(false);
    expect(clonedDetail.writingDiscipline).toEqual({ blockClipboard: true, timeLimitMinutes: 35 });
    expect(clonedDetail.practiceFlow).toEqual({ swapStep3And4: true, listeningIntroEndSeconds: 14 });

    const clonedCardId = String(clonedDetail.lessonContent?.preVocabulary?.cards[0]?._id ?? "");
    const clonedSecId = clonedDetail.sections[0]?.id ?? "";
    const clonedSeg = clonedDetail.lessonContent?.dictation?.segments[0];
    const clonedMatchItem = clonedDetail.lessonContent?.postVocabulary?.imageMatching?.items[0];
    const clonedTargetIds = (
      clonedDetail.lessonContent?.postVocabulary?.summaryWriting?.targetCardIds ?? []
    ).map(String);
    const clonedColId = String(clonedDetail.lessonContent?.writingSupport?.collocations[0]?._id ?? "");

    expect(clonedCardId).toMatch(/^[0-9a-fA-F]{24}$/);
    expect(clonedCardId).not.toBe(origCardId.toString());
    expect(clonedSeg?._id?.toString()).not.toBe(origSegId.toString());
    expect(clonedSeg?.sectionId?.toString()).toBe(clonedSecId);
    expect(clonedMatchItem?.cardId?.toString()).toBe(clonedCardId);
    expect(clonedTargetIds).toEqual([clonedCardId]);
    expect(clonedColId).not.toBe(origColId.toString());
  });
});
