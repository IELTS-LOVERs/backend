import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { BadRequestError } from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import * as minioConfig from "../../config/minio.js";
import { minioClient } from "../../config/minio.js";
import { runBackfillRichMediaIds } from "../../scripts/backfill-rich-media-ids.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { buildResultDetails } from "../attempts/attempt-grading.js";
import {
  buildCandidateExam,
  collectExamMediaIds,
} from "../attempts/attempt-candidate.builder.js";
import { getAttemptResult, getAttemptReview } from "../attempts/attempt-reporting.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import type { RawExamObject } from "../attempts/attempt.types.js";
import { signAccessToken } from "../auth/auth.service.js";
import { CollectionModel } from "../collections/collection.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { MediaModel } from "../media/media.model.js";
import { deleteMedia } from "../media/media.service.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { UserVocabularyModel } from "../vocabulary/user-vocabulary.model.js";
import { ExamModel, type IExam } from "./exam.model.js";
import { getById, update } from "./exam.service.js";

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

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function createTeacherAuth() {
  const id = new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: "teacher-roundtrip@example.com",
    role: "teacher",
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
    teacherProfile: {
      mode: "full",
      assignedClassIds: [],
      assignedStudentIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    },
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => ({
    select: vi.fn().mockImplementation(() => {
      const p = Promise.resolve(user) as Promise<IUser> & { lean: () => Promise<IUser> };
      p.lean = vi.fn().mockResolvedValue(user);
      return p;
    }),
  })) as never);

  return { id: id.toString(), token: signAccessToken(user, sessionId) };
}

describe("Phase 2 Challenger — HTTP Round-Trip, contentRevision, Privacy, deleteMedia & Backfill", () => {
  it("POST -> GET -> PUT -> PATCH /resources -> GET -> clone through Express preserves all Phase 2 fields and exact vocabularyItems[]._id", async () => {
    const { id: teacherId, token } = createTeacherAuth();
    const examId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const groupId = new mongoose.Types.ObjectId();
    const questionId = new mongoose.Types.ObjectId();
    const expImgId = new mongoose.Types.ObjectId();
    const notesImgId = new mongoose.Types.ObjectId();
    const solDocId = new mongoose.Types.ObjectId();
    const vocabId = new mongoose.Types.ObjectId();
    const vocabAudioId = new mongoose.Types.ObjectId();
    const vocabImgId = new mongoose.Types.ObjectId();

    const explanationDoc1 = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Initial explanation", marks: [{ type: "textStyle", attrs: { color: "#1749b8" } }] }],
        },
        { type: "image", attrs: { mediaId: expImgId.toString(), alt: "Exp" } },
      ],
    };
    const solutionNotesDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Notes body" }] },
        { type: "image", attrs: { mediaId: notesImgId.toString(), alt: "Notes" } },
      ],
    };

    let storedExam: Record<string, unknown> | undefined;
    let clonedDoc: Record<string, unknown> | undefined;

    vi.spyOn(ExamModel, "create").mockImplementation((doc: unknown) => {
      const d = doc as Record<string, unknown>;
      if (!storedExam) {
        const mappedSections = (d.sections as Array<Record<string, unknown>>).map((s) => ({
          ...s,
          _id: sectionId,
          questionGroups: (s.questionGroups as Array<Record<string, unknown>>).map((g) => ({
            ...g,
            _id: groupId,
            questions: (g.questions as Array<Record<string, unknown>>).map((q) => ({
              ...q,
              _id: questionId,
            })),
          })),
        }));
        storedExam = {
          ...d,
          _id: examId,
          sections: mappedSections,
          contentRevision: 0,
          toObject() {
            return this;
          },
          save: vi.fn().mockImplementation(() => Promise.resolve(storedExam)),
        };
        return Promise.resolve(storedExam) as never;
      }
      clonedDoc = { ...d, _id: new mongoose.Types.ObjectId(), status: "draft" };
      return Promise.resolve(clonedDoc) as never;
    });

    vi.spyOn(ExamModel, "findById").mockImplementation(() => {
      if (!storedExam) return null as never;
      return Object.assign(storedExam, {
        populate: vi.fn().mockResolvedValue(storedExam),
      }) as never;
    });
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(MediaModel, "find").mockImplementation(() => ({
      select: vi.fn().mockResolvedValue([
        { _id: expImgId, key: "uploads/image/exp.png", type: "image", originalName: "exp.png" },
        { _id: notesImgId, key: "uploads/image/notes.png", type: "image", originalName: "notes.png" },
        { _id: solDocId, key: "uploads/document/sol.pdf", type: "document", originalName: "sol.pdf" },
        { _id: vocabAudioId, key: "uploads/audio/v.mp3", type: "audio", originalName: "v.mp3" },
        { _id: vocabImgId, key: "uploads/image/v.png", type: "image", originalName: "v.png" },
      ]),
    }) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/${key}`)
    );

    // 1. POST /api/exams
    const postRes = await fetch(`${baseUrl}/api/exams`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "HTTP Roundtrip Exam",
        kind: "practice",
        durationMinutes: 30,
        postSubmissionResources: {
          solutionNotes: "Notes body",
          solutionNotesDoc,
          solutionDocumentMediaId: solDocId.toString(),
          vocabularyItems: [
            {
              _id: vocabId.toString(),
              word: "mitigate",
              phonetic: "/ˈmɪtɪɡeɪt/",
              partOfSpeech: "verb",
              meaning: "giảm nhẹ",
              meaningEn: "make less severe",
              contextSentence: "Mitigate climate change.",
              examples: ["Ex 1"],
              synonyms: ["alleviate"],
              antonyms: ["worsen"],
              audioMediaId: vocabAudioId.toString(),
              imageMediaId: vocabImgId.toString(),
            },
          ],
        },
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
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
                    explanation: "Initial explanation",
                    explanationDoc: explanationDoc1,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(postRes.status).toBe(201);

    // 2. GET /api/exams/:id
    const get1 = await fetch(`${baseUrl}/api/exams/${examId.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(get1.status).toBe(200);
    const get1Body = (await get1.json()) as { data: Record<string, unknown> };
    expect((get1Body.data.sections as Array<Record<string, unknown>>)[0]).toBeDefined();

    // 3. PUT /api/exams/:id changing ONLY explanationDoc -> bumps contentRevision 0 -> 1
    const explanationDoc2 = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Revised explanation" }] }],
    };
    const putRes = await fetch(`${baseUrl}/api/exams/${examId.toString()}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sections: [
          {
            _id: sectionId.toString(),
            skill: "reading",
            part: 1,
            title: "Passage 1",
            mediaIds: [],
            questionGroups: [
              {
                _id: groupId.toString(),
                groupType: "short_answer",
                instructions: "Answer",
                config: {},
                questions: [
                  {
                    _id: questionId.toString(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["yes"],
                    points: 1,
                    explanation: "Initial explanation",
                    explanationDoc: explanationDoc2,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    expect(storedExam?.contentRevision).toBe(1);

    // Re-PUT identical explanationDoc -> contentRevision remains 1 (no spurious bump)
    const putSameRes = await fetch(`${baseUrl}/api/exams/${examId.toString()}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sections: [
          {
            _id: sectionId.toString(),
            skill: "reading",
            part: 1,
            title: "Passage 1",
            mediaIds: [],
            questionGroups: [
              {
                _id: groupId.toString(),
                groupType: "short_answer",
                instructions: "Answer",
                config: {},
                questions: [
                  {
                    _id: questionId.toString(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["yes"],
                    points: 1,
                    explanation: "Initial explanation",
                    explanationDoc: explanationDoc2,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(putSameRes.status).toBe(200);
    expect(storedExam?.contentRevision).toBe(1);

    // 4. PATCH /api/exams/:id/resources preserves exact vocabularyItems[]._id + locked fields
    const patchRes = await fetch(`${baseUrl}/api/exams/${examId.toString()}/resources`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        solutionNotes: "Updated notes",
        solutionNotesDoc,
        solutionDocumentMediaId: solDocId.toString(),
        vocabularyItems: [
          {
            _id: vocabId.toString(),
            word: "mitigate",
            phonetic: "/ˈmɪtɪɡeɪt/",
            partOfSpeech: "verb",
            meaning: "giảm nhẹ (v2)",
            meaningEn: "make less severe",
            contextSentence: "Mitigate climate change.",
            examples: ["Ex 1", "Ex 2"],
            synonyms: ["alleviate", "ease"],
            antonyms: ["worsen"],
            audioMediaId: vocabAudioId.toString(),
            imageMediaId: vocabImgId.toString(),
          },
        ],
      }),
    });
    expect(patchRes.status).toBe(200);

    // 5. GET /api/exams/:id verifies everything persisted cleanly
    const get2 = await fetch(`${baseUrl}/api/exams/${examId.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(get2.status).toBe(200);
    const get2Body = (await get2.json()) as {
      data: {
        contentRevision: number;
        sections: Array<{
          questionGroups: Array<{
            questions: Array<{ explanationDoc?: unknown }>;
          }>;
        }>;
        postSubmissionResources: {
          solutionNotesDoc?: unknown;
          solutionDocumentMediaId?: string;
          solutionDocumentUrl?: string;
          vocabularyItems?: Array<Record<string, unknown>>;
        };
      };
    };

    expect(get2Body.data.contentRevision).toBe(1);
    expect(get2Body.data.sections[0].questionGroups[0].questions[0].explanationDoc).toEqual(
      explanationDoc2
    );
    expect(get2Body.data.postSubmissionResources.solutionNotesDoc).toEqual(solutionNotesDoc);
    expect(String(get2Body.data.postSubmissionResources.solutionDocumentMediaId)).toBe(
      solDocId.toString()
    );
    expect(get2Body.data.postSubmissionResources.vocabularyItems?.[0]).toMatchObject({
      _id: vocabId.toString(),
      word: "mitigate",
      partOfSpeech: "verb",
      meaning: "giảm nhẹ (v2)",
      meaningEn: "make less severe",
      examples: ["Ex 1", "Ex 2"],
      synonyms: ["alleviate", "ease"],
      antonyms: ["worsen"],
      audioMediaId: vocabAudioId.toString(),
      imageMediaId: vocabImgId.toString(),
      audioUrl: "https://cdn.example.com/uploads/audio/v.mp3",
      imageUrl: "https://cdn.example.com/uploads/image/v.png",
    });

    // 6. POST /api/exams/:id/clone preserves rich docs & vocab fields
    const cloneRes = await fetch(`${baseUrl}/api/exams/${examId.toString()}/clone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(cloneRes.status).toBe(201);
    expect(clonedDoc).toBeDefined();
    expect(
      (
        (clonedDoc?.sections as IExam["sections"])[0].questionGroups[0].questions[0]
          .explanationDoc
      )
    ).toEqual(explanationDoc2);
    expect(
      (clonedDoc?.postSubmissionResources as NonNullable<IExam["postSubmissionResources"]>)
        .solutionNotesDoc
    ).toEqual(solutionNotesDoc);
    expect(teacherId).toBeTruthy();
  });

  it("preserves submit-time explanationDoc snapshot in getAttemptResult after teacher edits Exam.explanationDoc, and masks when !showScore", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const snapshotImgId = new mongoose.Types.ObjectId();
    const editedImgId = new mongoose.Types.ObjectId();

    const snapshotExplanationDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Snapshot at submit" }] },
        { type: "image", attrs: { mediaId: snapshotImgId.toString() } },
      ],
    };
    const editedLiveExplanationDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Teacher edited later" }] },
        { type: "image", attrs: { mediaId: editedImgId.toString() } },
      ],
    };

    const rawExamAtSubmit: RawExamObject = {
      _id: examId,
      title: "Snapshot Exam",
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              config: {},
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["paris"],
                  points: 1,
                  explanation: "Snapshot at submit",
                  explanationDoc: snapshotExplanationDoc,
                },
              ],
            },
          ],
        },
      ],
    };

    // CandidateExam during live attempt must never contain explanationDoc or snapshotImgId
    const candidate = buildCandidateExam(rawExamAtSubmit as unknown as IExam, new Map([[snapshotImgId.toString(), "https://cdn/leak.png"]]));
    expect(candidate.richMedia).toBeUndefined();
    expect(JSON.stringify(candidate)).not.toContain("Snapshot at submit");
    expect(collectExamMediaIds(rawExamAtSubmit as unknown as IExam)).toEqual([]);

    const snapshot = buildResultDetails(rawExamAtSubmit, [{ questionId: qId, value: "paris" }]);
    expect(snapshot.details[0]?.explanationDoc).toEqual(snapshotExplanationDoc);

    // Later, teacher edits Exam.explanationDoc to editedLiveExplanationDoc
    const liveEditedExam = {
      _id: examId,
      title: "Snapshot Exam",
      kind: "mock",
      status: "published",
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              config: {},
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["paris"],
                  points: 1,
                  explanation: "Teacher edited later",
                  explanationDoc: editedLiveExplanationDoc,
                },
              ],
            },
          ],
        },
      ],
    };

    // Visible attempt result returns submit-time snapshotExplanationDoc & presigns snapshotImgId (NOT editedImgId)
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        studentId,
        examId: { _id: examId, title: "Snapshot Exam", durationMinutes: 60 },
        assignmentId: null,
        status: "submitted",
        answers: [{ questionId: qId, value: "paris" }],
        scores: { readingRaw: 1, readingBand: 2.0 },
        resultDetails: snapshot.details,
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(liveEditedExam) }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: snapshotImgId, key: "uploads/image/snap.png", type: "image", originalName: "snap.png" },
      ]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((k: string) =>
      Promise.resolve(`https://cdn.example.com/${k}`)
    );

    const visibleResult = await getAttemptResult(new mongoose.Types.ObjectId().toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(visibleResult.details[0]?.explanationDoc).toEqual(snapshotExplanationDoc);
    expect(visibleResult.richMedia).toEqual({
      [snapshotImgId.toString()]: "https://cdn.example.com/uploads/image/snap.png",
    });
    expect(JSON.stringify(visibleResult)).not.toContain("Teacher edited later");

    // !showScore masks explanationDoc to null and omits richMedia on both getAttemptResult & getAttemptReview
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        studentId,
        examId: { _id: examId, title: "Snapshot Exam", durationMinutes: 60 },
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        status: "submitted",
        answers: [{ questionId: qId, value: "paris" }],
        scores: { readingRaw: 1 },
        resultDetails: snapshot.details,
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(liveEditedExam) }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const hiddenResult = await getAttemptResult(new mongoose.Types.ObjectId().toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(hiddenResult.showScore).toBe(false);
    expect(hiddenResult.details[0]?.explanationDoc).toBeNull();
    expect(hiddenResult.richMedia).toBeUndefined();

    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        studentId,
        examId,
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        status: "submitted",
        answers: [],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        ...liveEditedExam,
        durationMinutes: 60,
        toObject() {
          return this;
        },
      }),
    } as never);
    const hiddenReview = await getAttemptReview(new mongoose.Types.ObjectId().toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(hiddenReview.showScore).toBe(false);
    expect(hiddenReview.richMedia).toBeUndefined();
    expect(hiddenReview.exam.richMedia).toBeUndefined();
  });

  it("deleteMedia throws 400 MEDIA_IN_USE for media referenced only in explanationDoc/solutionNotesDoc/solutionDocumentMediaId/vocab and backfill handles dry-run + repeated runs idempotently", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const expOnlyMediaId = new mongoose.Types.ObjectId();

    // Update Exam with ONLY explanationDoc image -> richMediaIds must include expOnlyMediaId
    const storedExam: Record<string, unknown> = {
      _id: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(teacherId),
      title: "Media Guard Exam",
      kind: "practice",
      scoringMode: "raw",
      status: "draft",
      durationMinutes: 30,
      sections: [],
      richMediaIds: [],
      contentRevision: 0,
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    await update(
      String(storedExam._id),
      {
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "P1",
            mediaIds: [],
            questionGroups: [
              {
                groupType: "short_answer",
                instructions: "",
                config: {},
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["a"],
                    points: 1,
                    explanationDoc: {
                      type: "doc",
                      content: [{ type: "image", attrs: { mediaId: expOnlyMediaId.toString() } }],
                    },
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      } as never,
      teacherId,
      "teacher"
    );
    expect((storedExam.richMediaIds as mongoose.Types.ObjectId[]).map(String)).toEqual([
      expOnlyMediaId.toString(),
    ]);

    // deleteMedia checks ExamModel.exists with richMediaIds and rejects 400 MEDIA_IN_USE
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: expOnlyMediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/exp-only.png",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce({ _id: storedExam._id } as never);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    const removeObjSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(expOnlyMediaId.toString(), teacherId, "teacher")).rejects.toThrow(
      BadRequestError
    );
    expect(removeObjSpy).not.toHaveBeenCalled();

    // Backfill dry-run -> real run -> repeated run (idempotent)
    const examDbRow: { _id: mongoose.Types.ObjectId; sections: unknown[]; richMediaIds?: mongoose.Types.ObjectId[] } = {
      _id: new mongoose.Types.ObjectId(),
      sections: [
        {
          skill: "reading",
          part: 1,
          questionGroups: [
            {
              questions: [
                {
                  explanationDoc: {
                    type: "doc",
                    content: [{ type: "image", attrs: { mediaId: expOnlyMediaId.toString() } }],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const questionDbRow: { _id: mongoose.Types.ObjectId; questions: unknown[]; richMediaIds?: mongoose.Types.ObjectId[] } = {
      _id: new mongoose.Types.ObjectId(),
      questions: [],
    };

    const makeCursor = <T>(rows: T[]) => ({
      lean: () => ({
        cursor: () =>
          (async function* () {
            for (const row of rows) yield row;
          })(),
      }),
    });

    vi.spyOn(ExamModel, "find").mockImplementation(() => makeCursor([examDbRow]) as never);
    vi.spyOn(QuestionModel, "find").mockImplementation(() => makeCursor([questionDbRow]) as never);
    const examUpdateSpy = vi.spyOn(ExamModel, "updateOne").mockImplementation(((_f: unknown, u: unknown) => {
      examDbRow.richMediaIds = (u as { $set: { richMediaIds: mongoose.Types.ObjectId[] } }).$set.richMediaIds;
      return Promise.resolve({ modifiedCount: 1 }) as never;
    }) as never);
    const questionUpdateSpy = vi.spyOn(QuestionModel, "updateOne").mockImplementation(((_f: unknown, u: unknown) => {
      questionDbRow.richMediaIds = (u as { $set: { richMediaIds: mongoose.Types.ObjectId[] } }).$set.richMediaIds;
      return Promise.resolve({ modifiedCount: 1 }) as never;
    }) as never);

    // Dry-run: detects 1 exam + 1 question needing update, makes 0 writes
    const dryRes = await runBackfillRichMediaIds(true);
    expect(dryRes).toEqual({
      examsChecked: 1,
      examsUpdated: 1,
      examsSkipped: 0,
      questionsChecked: 1,
      questionsUpdated: 1,
      questionsSkipped: 0,
    });
    expect(examUpdateSpy).not.toHaveBeenCalled();
    expect(questionUpdateSpy).not.toHaveBeenCalled();

    // First real run: writes once
    const run1 = await runBackfillRichMediaIds(false);
    expect(run1.examsUpdated).toBe(1);
    expect(run1.questionsUpdated).toBe(1);
    expect(examUpdateSpy).toHaveBeenCalledTimes(1);
    expect(questionUpdateSpy).toHaveBeenCalledTimes(1);

    // Second real run: idempotent (0 updates, all skipped)
    const run2 = await runBackfillRichMediaIds(false);
    expect(run2).toEqual({
      examsChecked: 1,
      examsUpdated: 0,
      examsSkipped: 1,
      questionsChecked: 1,
      questionsUpdated: 0,
      questionsSkipped: 1,
    });
    expect(examUpdateSpy).toHaveBeenCalledTimes(1);
    expect(questionUpdateSpy).toHaveBeenCalledTimes(1);
  });

  it("getById for student never includes explanationDoc or post-submit richMedia", async () => {
    const studentId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId();
    const passageImgId = new mongoose.Types.ObjectId();
    const expImgId = new mongoose.Types.ObjectId();

    const exam = {
      _id: examId,
      title: "Student GetById Privacy",
      kind: "practice",
      status: "published",
      durationMinutes: 30,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "P1",
          passageDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: passageImgId.toString() } }] },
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
                  explanationDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: expImgId.toString() } }] },
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return this;
      },
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(exam),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: passageImgId, key: "uploads/image/p.png", type: "image", originalName: "p.png" },
      ]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((k: string) =>
      Promise.resolve(`https://cdn.example.com/${k}`)
    );

    const studentView = await getById(examId.toString(), studentId, "student");
    expect(studentView.richMedia).toEqual({
      [passageImgId.toString()]: "https://cdn.example.com/uploads/image/p.png",
    });
    expect(JSON.stringify(studentView)).not.toContain(expImgId.toString());
    expect(JSON.stringify(studentView)).not.toContain("explanationDoc");
  });
});
