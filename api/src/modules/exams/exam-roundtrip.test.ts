import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as minioConfig from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { MediaModel } from "../media/media.model.js";
import { clone } from "./exam-lifecycle.service.js";
import {
  collectExamReferencedMediaIds,
  examContentSignature,
  mapResourcesInput,
} from "./exam.mapper.js";
import { ExamModel, type IExam } from "./exam.model.js";
import type { ExamDetail } from "./exam.types.js";
import { create, getById, list, update, updateResources } from "./exam.service.js";
import {
  CreateExamSchema,
  UpdateExamResourcesSchema,
  UpdateExamSchema,
} from "./exam.validation.js";

afterEach(() => {
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

describe("Phase 2 Round-Trip Validation (explanationDoc, solutionNotesDoc, solutionDocumentMediaId, VocabularyCard)", () => {
  const imgId = new mongoose.Types.ObjectId().toString();
  const docMediaId = new mongoose.Types.ObjectId().toString();
  const audioId = new mongoose.Types.ObjectId().toString();
  const vocabImgId = new mongoose.Types.ObjectId().toString();
  const vocabId = new mongoose.Types.ObjectId().toString();

  const richExplanation = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "Key insight",
            marks: [{ type: "textStyle", attrs: { color: "#1749b8" } }],
          },
        ],
      },
      {
        type: "image",
        attrs: { mediaId: imgId, alt: "Chart", widthPct: 75 },
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Clue" }] }] },
              { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "Line 4" }] }] },
            ],
          },
        ],
      },
    ],
  };

  it("accepts explanationDoc, solutionNotesDoc, solutionDocumentMediaId, and locked VocabularyCard fields", () => {
    const createParsed = CreateExamSchema.safeParse({
      body: {
        title: "Roundtrip Exam",
        kind: "practice",
        postSubmissionResources: {
          solutionNotesDoc: richExplanation,
          solutionDocumentMediaId: docMediaId,
          vocabularyItems: [
            {
              _id: vocabId,
              word: "ubiquitous",
              phonetic: "/juːˈbɪk.wɪ.təs/",
              partOfSpeech: "adjective",
              meaning: "có mặt khắp nơi",
              meaningEn: "present everywhere",
              contextSentence: "Smartphones are ubiquitous.",
              examples: ["AI tools are becoming ubiquitous."],
              synonyms: ["omnipresent", "pervasive"],
              antonyms: ["rare", "scarce"],
              audioMediaId: audioId,
              imageMediaId: vocabImgId,
            },
          ],
        },
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            questionGroups: [
              {
                groupType: "short_answer",
                instructions: "Answer",
                config: {},
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Where?",
                    acceptedAnswers: ["Line 4"],
                    explanation: "Key insight",
                    explanationDoc: richExplanation,
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(createParsed.success).toBe(true);
    if (createParsed.success) {
      const q = createParsed.data.body.sections[0]?.questionGroups[0]?.questions[0];
      expect(q?.explanationDoc).toEqual(richExplanation);
      const res = createParsed.data.body.postSubmissionResources;
      expect(res?.solutionNotesDoc).toEqual(richExplanation);
      expect(res?.solutionDocumentMediaId).toBe(docMediaId);
      expect(res?.vocabularyItems[0]?._id).toBe(vocabId);
      expect(res?.vocabularyItems[0]?.partOfSpeech).toBe("adjective");
      expect(res?.vocabularyItems[0]?.examples).toEqual(["AI tools are becoming ubiquitous."]);
    }

    const resourcesParsed = UpdateExamResourcesSchema.safeParse({
      params: { id: new mongoose.Types.ObjectId().toString() },
      body: {
        solutionNotesDoc: richExplanation,
        solutionDocumentMediaId: docMediaId,
        vocabularyItems: [
          {
            _id: vocabId,
            word: "mitigate",
            partOfSpeech: "phrasal_verb",
            meaning: "giảm nhẹ",
            examples: ["Ex 1", "Ex 2", "Ex 3", "Ex 4", "Ex 5"],
            synonyms: ["alleviate"],
            antonyms: ["aggravate"],
            audioMediaId: audioId,
            imageMediaId: vocabImgId,
          },
        ],
      },
    });
    expect(resourcesParsed.success).toBe(true);

    // Rejects > 5 examples
    expect(
      UpdateExamResourcesSchema.safeParse({
        params: { id: new mongoose.Types.ObjectId().toString() },
        body: {
          vocabularyItems: [
            {
              word: "too-many",
              meaning: "quá nhiều",
              examples: ["1", "2", "3", "4", "5", "6"],
            },
          ],
        },
      }).success
    ).toBe(false);
  });

  it("rejects invalid explanationDoc in UpdateExamSchema", () => {
    const res = UpdateExamSchema.safeParse({
      params: { id: new mongoose.Types.ObjectId().toString() },
      body: {
        sections: [
          {
            skill: "reading",
            part: 1,
            questionGroups: [
              {
                groupType: "short_answer",
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    explanationDoc: {
                      type: "doc",
                      content: [{ type: "image", attrs: { src: "data:image/png;base64,abc" } }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(res.success).toBe(false);
  });
});

describe("Exam Round-Trip Persistence & Presigning (POST -> GET -> PATCH -> PATCH /resources -> GET)", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const passageImgId = new mongoose.Types.ObjectId();
  const expImgId = new mongoose.Types.ObjectId();
  const notesImgId = new mongoose.Types.ObjectId();
  const solutionDocMediaId = new mongoose.Types.ObjectId();
  const vocabAudioId = new mongoose.Types.ObjectId();
  const vocabImageId = new mongoose.Types.ObjectId();
  const stableVocabId = new mongoose.Types.ObjectId();

  it("preserves explanationDoc, solutionNotesDoc, solutionDocumentMediaId, vocabularyItems._id + fields, and richMediaIds across create -> getById -> update -> updateResources -> getById", async () => {
    const passageDoc = {
      type: "doc",
      content: [{ type: "image", attrs: { mediaId: passageImgId.toString() } }],
    };
    const explanationDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Because of paragraph B" }] },
        { type: "image", attrs: { mediaId: expImgId.toString() } },
      ],
    };
    const solutionNotesDoc = {
      type: "doc",
      content: [{ type: "image", attrs: { mediaId: notesImgId.toString() } }],
    };

    let storedExam: Record<string, unknown> | undefined;

    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      const d = doc as Record<string, unknown>;
      storedExam = {
        ...d,
        _id: examId,
        contentRevision: 0,
        toObject() {
          return this;
        },
        save: vi.fn().mockImplementation(() => Promise.resolve(storedExam)),
      };
      return Promise.resolve(storedExam) as never;
    });

    await create(
      {
        title: "Round-Trip Full Exam",
        kind: "practice",
        durationMinutes: 30,
        postSubmissionResources: {
          solutionNotes: "Note",
          solutionNotesDoc,
          solutionDocumentMediaId: solutionDocMediaId.toString(),
          vocabularyItems: [
            {
              _id: stableVocabId.toString(),
              word: "resilient",
              phonetic: "/rɪˈzɪl.i.ənt/",
              partOfSpeech: "adjective",
              meaning: "kiên cường",
              meaningEn: "able to recover quickly",
              contextSentence: "Resilient ecosystems adapt.",
              examples: ["Example A"],
              synonyms: ["hardy"],
              antonyms: ["fragile"],
              audioMediaId: vocabAudioId.toString(),
              imageMediaId: vocabImageId.toString(),
            },
          ],
        },
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            passageDoc,
            mediaIds: [],
            questionGroups: [
              {
                groupType: "short_answer",
                instructions: "Answer",
                config: {},
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["yes"],
                    points: 1,
                    explanation: "Because of paragraph B",
                    explanationDoc,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      } as never,
      teacherId.toString()
    );

    expect((storedExam?.richMediaIds as mongoose.Types.ObjectId[]).map(String).sort()).toEqual(
      [passageImgId, expImgId, notesImgId, solutionDocMediaId, vocabAudioId, vocabImageId]
        .map(String)
        .sort()
    );

    // Mock MediaModel & presign for getById
    const mediaRecords = [
      { _id: passageImgId, key: "uploads/image/p.png", type: "image", originalName: "p.png" },
      { _id: expImgId, key: "uploads/image/e.png", type: "image", originalName: "e.png" },
      { _id: notesImgId, key: "uploads/image/n.png", type: "image", originalName: "n.png" },
      { _id: solutionDocMediaId, key: "uploads/document/guide.pdf", type: "document", originalName: "guide.pdf" },
      { _id: vocabAudioId, key: "uploads/audio/word.mp3", type: "audio", originalName: "word.mp3" },
      { _id: vocabImageId, key: "uploads/image/word.png", type: "image", originalName: "word.png" },
    ];
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue(mediaRecords),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/signed/${key}`)
    );
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(ExamModel, "findById").mockImplementation(() => {
      const res = {
        populate: vi.fn().mockResolvedValue(storedExam),
        ...storedExam,
      };
      return res as never;
    });

    // 1. GET /api/exams/:id (teacher)
    const detail1 = (await getById(examId.toString(), teacherId.toString(), "teacher")) as ExamDetail;
    expect(detail1.sections[0].questionGroups[0].questions[0].explanationDoc).toEqual(explanationDoc);
    expect(detail1.richMedia).toEqual({
      [passageImgId.toString()]: "https://cdn.example.com/signed/uploads/image/p.png",
      [expImgId.toString()]: "https://cdn.example.com/signed/uploads/image/e.png",
      [notesImgId.toString()]: "https://cdn.example.com/signed/uploads/image/n.png",
    });
    expect(detail1.postSubmissionResources?.solutionDocumentUrl).toBe(
      "https://cdn.example.com/signed/uploads/document/guide.pdf"
    );
    expect(detail1.postSubmissionResources?.solutionNotesDoc).toEqual(solutionNotesDoc);
    expect(detail1.postSubmissionResources?.vocabularyItems?.[0]?._id?.toString()).toBe(
      stableVocabId.toString()
    );
    expect(detail1.postSubmissionResources?.vocabularyItems?.[0]?.audioUrl).toBe(
      "https://cdn.example.com/signed/uploads/audio/word.mp3"
    );
    expect(detail1.postSubmissionResources?.vocabularyItems?.[0]?.imageUrl).toBe(
      "https://cdn.example.com/signed/uploads/image/word.png"
    );

    // 2. PATCH/PUT update() bumps contentRevision when explanationDoc changes
    const updatedExpDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Updated explanation" }] }],
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    await update(
      examId.toString(),
      {
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            passageDoc,
            mediaIds: [],
            questionGroups: [
              {
                groupType: "short_answer",
                instructions: "Answer",
                config: {},
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["yes"],
                    points: 1,
                    explanation: "Updated explanation",
                    explanationDoc: updatedExpDoc,
                    mediaIds: [],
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

    expect(
      (storedExam as unknown as IExam).sections[0].questionGroups[0].questions[0].explanationDoc
    ).toEqual(updatedExpDoc);
    expect((storedExam?.richMediaIds as mongoose.Types.ObjectId[]).map(String)).not.toContain(
      expImgId.toString()
    );

    // 3. PATCH /resources preserves vocabularyItems[]._id and updates richMediaIds
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    const updatedRes = await updateResources(
      examId.toString(),
      {
        solutionNotesDoc,
        solutionDocumentMediaId: solutionDocMediaId.toString(),
        vocabularyItems: [
          {
            _id: stableVocabId.toString(),
            word: "resilient",
            partOfSpeech: "adjective",
            meaning: "kiên cường (updated)",
            meaningEn: "strong",
            examples: ["New example"],
            synonyms: ["tough"],
            antonyms: ["weak"],
            audioMediaId: vocabAudioId.toString(),
            imageMediaId: vocabImageId.toString(),
          },
        ],
      } as never,
      teacherId.toString(),
      "teacher"
    );

    expect(updatedRes?.vocabularyItems?.[0]?._id?.toString()).toBe(stableVocabId.toString());
    expect(updatedRes?.vocabularyItems?.[0]?.meaning).toBe("kiên cường (updated)");
    expect(updatedRes?.vocabularyItems?.[0]?.examples).toEqual(["New example"]);
    expect(updatedRes?.solutionNotesDoc).toEqual(solutionNotesDoc);
    expect(updatedRes?.solutionDocumentMediaId?.toString()).toBe(solutionDocMediaId.toString());
    expect((storedExam?.richMediaIds as mongoose.Types.ObjectId[]).map(String)).toContain(
      notesImgId.toString()
    );
  });

  it("examContentSignature changes when explanationDoc changes", () => {
    const baseSections = [
      {
        _id: new mongoose.Types.ObjectId(),
        skill: "reading" as const,
        part: 1,
        title: "P1",
        mediaIds: [],
        questionGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "short_answer" as const,
            instructions: "",
            config: {},
            questions: [
              {
                _id: new mongoose.Types.ObjectId(),
                questionNumber: 1,
                prompt: "Q1",
                acceptedAnswers: ["a"],
                points: 1,
                explanation: "exp",
                explanationDoc: { type: "doc", content: [{ type: "paragraph" }] },
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ];
    const sig1 = examContentSignature(baseSections);
    baseSections[0].questionGroups[0].questions[0].explanationDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "changed" }] }],
    };
    const sig2 = examContentSignature(baseSections);
    expect(sig1).not.toBe(sig2);
  });

  it("list() projection excludes explanationDoc and solutionNotesDoc", async () => {
    let selectArg = "";
    const chain = {
      select: vi.fn().mockImplementation((arg: string) => {
        selectArg = arg;
        return chain;
      }),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(ExamModel, "find").mockReturnValueOnce(chain as never);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await list(teacherId.toString(), "teacher", { page: 1, limit: 10 });
    expect(selectArg).toContain("-sections.questionGroups.questions.explanationDoc");
    expect(selectArg).toContain("-postSubmissionResources.solutionNotesDoc");
  });

  it("clone() copies explanationDoc, solutionNotesDoc, solutionDocumentMediaId, full vocabularyItems (new _id), and recomputes richMediaIds", async () => {
    const original = {
      _id: examId,
      title: "Original",
      kind: "practice",
      scoringMode: "raw",
      durationMinutes: 30,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "P1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["a"],
                  points: 1,
                  explanationDoc: {
                    type: "doc",
                    content: [{ type: "image", attrs: { mediaId: expImgId.toString() } }],
                  },
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      postSubmissionResources: {
        solutionDocumentMediaId: solutionDocMediaId,
        solutionNotesDoc: {
          type: "doc",
          content: [{ type: "image", attrs: { mediaId: notesImgId.toString() } }],
        },
        vocabularyItems: [
          {
            _id: stableVocabId,
            word: "lucid",
            partOfSpeech: "adjective",
            meaning: "rõ ràng",
            meaningEn: "clear",
            examples: ["Lucid dream"],
            synonyms: ["clear"],
            antonyms: ["vague"],
            audioMediaId: vocabAudioId,
            imageMediaId: vocabImageId,
          },
        ],
      },
      createdBy: teacherId,
    } as unknown as IExam;

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(original as never);
    let createdPayload: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((payload: unknown) => {
      createdPayload = payload as Record<string, unknown>;
      return Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        title: (payload as { title: string }).title,
        status: "draft",
      }) as never;
    });

    await clone(examId.toString(), teacherId.toString(), "teacher");

    const clonedSections = createdPayload?.sections as IExam["sections"];
    expect(clonedSections[0].questionGroups[0].questions[0].explanationDoc).toEqual(
      original.sections[0].questionGroups[0].questions[0].explanationDoc
    );
    const clonedRes = createdPayload?.postSubmissionResources as NonNullable<
      IExam["postSubmissionResources"]
    >;
    expect(clonedRes.solutionDocumentMediaId).toEqual(solutionDocMediaId);
    expect(clonedRes.solutionNotesDoc).toEqual(original.postSubmissionResources?.solutionNotesDoc);
    expect(clonedRes.vocabularyItems[0]._id).toBeUndefined();
    expect(clonedRes.vocabularyItems[0]).toMatchObject({
      word: "lucid",
      partOfSpeech: "adjective",
      meaningEn: "clear",
      examples: ["Lucid dream"],
      synonyms: ["clear"],
      antonyms: ["vague"],
      audioMediaId: vocabAudioId,
      imageMediaId: vocabImageId,
    });
    expect((createdPayload?.richMediaIds as mongoose.Types.ObjectId[]).map(String).sort()).toEqual(
      [expImgId, notesImgId, solutionDocMediaId, vocabAudioId, vocabImageId].map(String).sort()
    );
  });

  it("mapResourcesInput and collectExamReferencedMediaIds are exported and handle new fields", () => {
    const mapped = mapResourcesInput({
      solutionNotesDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: notesImgId.toString() } }] },
      solutionDocumentMediaId: solutionDocMediaId.toString(),
      vocabularyItems: [
        {
          _id: stableVocabId.toString(),
          word: "test",
          meaning: "thử",
          partOfSpeech: "noun",
          examples: ["ex"],
          synonyms: ["trial"],
          antonyms: ["final"],
          audioMediaId: vocabAudioId.toString(),
          imageMediaId: vocabImageId.toString(),
        },
      ],
    });
    expect(mapped?.vocabularyItems?.[0]?._id?.toString()).toBe(stableVocabId.toString());
    expect(collectExamReferencedMediaIds({ postSubmissionResources: mapped } as never).sort()).toEqual(
      [notesImgId, solutionDocMediaId, vocabAudioId, vocabImageId].map(String).sort()
    );
  });
});
