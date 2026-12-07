import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import * as minioConfig from "../../config/minio.js";
import { signAccessToken } from "../auth/auth.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { deleteMedia } from "../media/media.service.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { UserVocabularyModel } from "./user-vocabulary.model.js";
import { VocabularyReviewLogModel } from "./vocabulary-review-log.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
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
  opts: { id?: mongoose.Types.ObjectId; accountTier?: "free" | "premium" } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "premium",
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

function makeChainableQuery<T>(value: T) {
  const query = {
    select: vi.fn().mockReturnThis(),
    sort: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    populate: vi.fn().mockReturnThis(),
    lean: vi.fn().mockResolvedValue(value),
    then: (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(value).then(onFulfilled, onRejected),
  };
  return query;
}

describe("vocabulary.routes", () => {
  const prevPremiumFlag = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    env.ENABLE_PREMIUM_TIERS = false;
    vi.spyOn(MediaModel, "find").mockImplementation((() => makeChainableQuery([])) as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValue("https://cdn.example.com/signed");
  });

  afterEach(() => {
    env.ENABLE_PREMIUM_TIERS = prevPremiumFlag;
    vi.restoreAllMocks();
    invalidateAuthUserCache();
  });

  it("requires authentication and restricts vocabulary routes to students", async () => {
    const unauth = await fetch(`${baseUrl}/api/vocabulary`);
    expect(unauth.status).toBe(401);

    const teacher = mockAuthUser("teacher");
    const forbidden = await fetch(`${baseUrl}/api/vocabulary`, {
      headers: { Authorization: `Bearer ${teacher.token}` },
    });
    expect(forbidden.status).toBe(403);
  });

  it("enforces Pro tier on write/review routes while keeping GET/PATCH/DELETE readable when ENABLE_PREMIUM_TIERS=true", async () => {
    env.ENABLE_PREMIUM_TIERS = true;
    const freeStudent = mockAuthUser("student", { accountTier: "free" });

    const postRes = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeStudent.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        word: "resilient",
        meaningVi: "kiên cường",
        source: { type: "manual" },
      }),
    });
    expect(postRes.status).toBe(403);
    expect((await postRes.json()).error.code).toBe("PREMIUM_REQUIRED");

    const bulkRes = await fetch(`${baseUrl}/api/vocabulary/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeStudent.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: {
          type: "exam_card",
          examId: new mongoose.Types.ObjectId().toString(),
        },
        cardIds: [new mongoose.Types.ObjectId().toString()],
      }),
    });
    expect(bulkRes.status).toBe(403);

    const queueRes = await fetch(`${baseUrl}/api/vocabulary/review-queue`, {
      headers: { Authorization: `Bearer ${freeStudent.token}` },
    });
    expect(queueRes.status).toBe(403);

    const reviewRes = await fetch(
      `${baseUrl}/api/vocabulary/${new mongoose.Types.ObjectId().toString()}/review`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${freeStudent.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          quality: 4,
          reviewedAt: new Date().toISOString(),
          clientReviewId: randomUUID(),
        }),
      }
    );
    expect(reviewRes.status).toBe(403);

    vi.spyOn(UserVocabularyModel, "find").mockImplementation((() =>
      makeChainableQuery([])
    ) as never);
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValue(0 as never);

    const listRes = await fetch(`${baseUrl}/api/vocabulary`, {
      headers: { Authorization: `Bearer ${freeStudent.token}` },
    });
    expect(listRes.status).toBe(200);

    const existsRes = await fetch(`${baseUrl}/api/vocabulary/exists?keys=resilient`, {
      headers: { Authorization: `Bearer ${freeStudent.token}` },
    });
    expect(existsRes.status).toBe(200);
  });

  it("saves freeform word with normalized key, strips client mediaIds, and upserts duplicate merging sources/tags without overwriting meaningVi/note", async () => {
    const student = mockAuthUser("student");
    const fakeClientMediaId = new mongoose.Types.ObjectId().toString();
    const vocabId = new mongoose.Types.ObjectId();

    vi.spyOn(UserVocabularyModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValueOnce(12 as never);

    let createdPayload: Record<string, unknown> | undefined;
    vi.spyOn(UserVocabularyModel, "create").mockImplementationOnce((async (doc: unknown) => {
      createdPayload = doc as Record<string, unknown>;
      return {
        ...(doc as Record<string, unknown>),
        _id: vocabId,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }) as never);

    const createRes = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        word: "  Technology! ",
        meaningVi: "công nghệ",
        tags: ["IELTS", "Tech"],
        note: "ghi chú riêng",
        imageMediaId: fakeClientMediaId,
        audioMediaId: fakeClientMediaId,
        source: { type: "dictionary" },
      }),
    });

    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    expect(createBody.data.created).toBe(true);
    expect(createBody.data.item.key).toBe("technology");
    expect(createdPayload?.imageMediaId).toBeUndefined();
    expect(createdPayload?.audioMediaId).toBeUndefined();
    expect(createdPayload?.tags).toEqual(["ielts", "tech"]);

    // Second save (duplicate normalized key) -> 200 created: false, merges tags/sources, preserves student's meaningVi & note
    const existingDoc = {
      _id: vocabId,
      userId: student.id,
      key: "technology",
      word: "Technology",
      meaningVi: "công nghệ (đã sửa)",
      note: "ghi chú của học viên",
      tags: ["ielts"],
      sources: [{ type: "dictionary", at: new Date("2026-12-01T00:00:00.000Z") }],
      examples: [],
      synonyms: [],
      antonyms: [],
      srs: {
        repetitions: 0,
        interval: 0,
        easeFactor: 2.5,
        nextReviewAt: new Date("2026-12-01T00:00:00.000Z"),
        lastReviewedAt: null,
        lapses: 0,
      },
      status: "new",
      archivedAt: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-01T00:00:00.000Z"),
      save: vi.fn().mockImplementation(async function (this: unknown) {
        return this;
      }),
    };

    vi.spyOn(UserVocabularyModel, "findOne").mockResolvedValueOnce(existingDoc as never);

    const dupRes = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        word: "technology",
        meaningVi: "nghĩa mới bị bỏ qua",
        note: "note mới bị bỏ qua",
        tags: ["writing"],
        source: { type: "manual" },
      }),
    });

    expect(dupRes.status).toBe(200);
    const dupBody = await dupRes.json();
    expect(dupBody.data.created).toBe(false);
    expect(dupBody.data.item.meaningVi).toBe("công nghệ (đã sửa)");
    expect(dupBody.data.item.note).toBe("ghi chú của học viên");
    expect(dupBody.data.item.tags).toEqual(["ielts", "writing"]);
    expect(dupBody.data.item.sources).toHaveLength(2);
  });

  it("enforces 5,000 word cap for new words", async () => {
    const student = mockAuthUser("student");
    vi.spyOn(UserVocabularyModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValueOnce(5000 as never);

    const res = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        word: "overflow",
        meaningVi: "tràn",
        source: { type: "manual" },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toContain("Sổ từ vựng đã đầy");
  });

  it("saves exam_card copying server fields/mediaIds and enforces SCORE_HIDDEN on post_resources", async () => {
    const student = mockAuthUser("student");
    const examId = new mongoose.Types.ObjectId();
    const cardId = new mongoose.Types.ObjectId();
    const postCardId = new mongoose.Types.ObjectId();
    const imgId = new mongoose.Types.ObjectId();
    const audioId = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: examId,
      status: "published",
      kind: "practice",
      lessonContent: {
        preVocabulary: {
          cards: [
            {
              _id: cardId,
              word: "Mitigate",
              phonetic: "/ˈmɪt.ɪ.ɡeɪt/",
              partOfSpeech: "verb",
              meaning: "giảm nhẹ",
              meaningEn: "make less severe",
              examples: ["Measures to mitigate climate risk."],
              synonyms: ["alleviate"],
              antonyms: ["aggravate"],
              imageMediaId: imgId,
              audioMediaId: audioId,
            },
          ],
        },
      },
      postSubmissionResources: {
        vocabularyItems: [
          {
            _id: postCardId,
            word: "Ubiquitous",
            meaning: "phổ biến khắp nơi",
          },
        ],
      },
    };

    vi.spyOn(ExamModel, "findById").mockImplementation((() =>
      makeChainableQuery(examDoc)
    ) as never);
    vi.spyOn(UserVocabularyModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(UserVocabularyModel, "create").mockImplementationOnce((async (doc: unknown) => ({
      ...(doc as Record<string, unknown>),
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })) as never);
    vi.spyOn(MediaModel, "find").mockImplementation((() =>
      makeChainableQuery([
        { _id: imgId, key: "uploads/image/card.png" },
        { _id: audioId, key: "uploads/audio/card.mp3" },
      ])
    ) as never);

    const cardRes = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: {
          type: "exam_card",
          examId: examId.toString(),
          cardId: cardId.toString(),
        },
      }),
    });
    expect(cardRes.status).toBe(201);
    const cardBody = await cardRes.json();
    expect(cardBody.data.item.word).toBe("Mitigate");
    expect(cardBody.data.item.ipa).toBe("/ˈmɪt.ɪ.ɡeɪt/");
    expect(cardBody.data.item.imageMediaId).toBe(imgId.toString());
    expect(cardBody.data.item.audioMediaId).toBe(audioId.toString());
    expect(cardBody.data.item.imageUrl).toBe("https://cdn.example.com/signed");

    // post_resources with hidden score -> 403 SCORE_HIDDEN
    const hiddenAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: student.id,
      examId,
      status: "submitted",
      showScore: false,
      assignmentId: { showScoreAfterSubmit: false },
    };
    vi.spyOn(AttemptModel, "findOne").mockImplementationOnce((() =>
      makeChainableQuery(hiddenAttempt)
    ) as never);

    const hiddenRes = await fetch(`${baseUrl}/api/vocabulary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: {
          type: "post_resources",
          examId: examId.toString(),
          cardId: postCardId.toString(),
        },
      }),
    });
    expect(hiddenRes.status).toBe(403);
    expect((await hiddenRes.json()).error.code).toBe("SCORE_HIDDEN");
  });

  it("checks saved keys via GET /exists and rejects > 100 keys", async () => {
    const student = mockAuthUser("student");
    vi.spyOn(UserVocabularyModel, "find").mockImplementationOnce((() =>
      makeChainableQuery([{ key: "technology" }, { key: "resilient" }])
    ) as never);

    const res = await fetch(
      `${baseUrl}/api/vocabulary/exists?keys=${encodeURIComponent("Technology , resilient, missing")}`,
      { headers: { Authorization: `Bearer ${student.token}` } }
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ saved: ["technology", "resilient"] });

    const tooMany = Array.from({ length: 101 }, (_, i) => `word${i}`).join(",");
    const errRes = await fetch(
      `${baseUrl}/api/vocabulary/exists?keys=${encodeURIComponent(tooMany)}`,
      { headers: { Authorization: `Bearer ${student.token}` } }
    );
    expect(errRes.status).toBe(400);
  });

  it("builds review-queue with due cards sorted nextReviewAt asc plus up to 10 new cards minus today's already-introduced new cards", async () => {
    const student = mockAuthUser("student");
    const dueCardId = new mongoose.Types.ObjectId();
    const newCardId = new mongoose.Types.ObjectId();

    const dueCard = {
      _id: dueCardId,
      userId: student.id,
      key: "mitigate",
      word: "Mitigate",
      meaningVi: "giảm nhẹ",
      examples: [],
      synonyms: [],
      antonyms: [],
      tags: [],
      sources: [],
      srs: {
        repetitions: 1,
        interval: 1,
        easeFactor: 2.5,
        nextReviewAt: new Date("2026-12-06T00:00:00.000Z"),
        lastReviewedAt: new Date("2026-12-05T00:00:00.000Z"),
        lapses: 0,
      },
      status: "learning",
      archivedAt: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-05T00:00:00.000Z"),
    };

    const newCard = {
      _id: newCardId,
      userId: student.id,
      key: "ubiquitous",
      word: "Ubiquitous",
      meaningVi: "phổ biến",
      examples: [],
      synonyms: [],
      antonyms: [],
      tags: [],
      sources: [],
      srs: {
        repetitions: 0,
        interval: 0,
        easeFactor: 2.5,
        nextReviewAt: new Date(),
        lastReviewedAt: null,
        lapses: 0,
      },
      status: "new",
      archivedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    vi.spyOn(UserVocabularyModel, "countDocuments")
      .mockResolvedValueOnce(1 as never) // dueTotal
      .mockResolvedValueOnce(4 as never); // availableNewCount
    vi.spyOn(VocabularyReviewLogModel, "countDocuments").mockResolvedValueOnce(8 as never); // 8 new cards introduced today -> cap 2 remaining!

    let newLimitRequested = 0;
    vi.spyOn(UserVocabularyModel, "find")
      .mockImplementationOnce((() => makeChainableQuery([dueCard])) as never)
      .mockImplementationOnce((() => {
        const q = makeChainableQuery([newCard]);
        q.limit = vi.fn().mockImplementation((n: number) => {
          newLimitRequested = n;
          return q;
        });
        return q;
      }) as never);

    const res = await fetch(`${baseUrl}/api/vocabulary/review-queue?limit=20`, {
      headers: { Authorization: `Bearer ${student.token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(newLimitRequested).toBe(2); // min(slotsLeft=19, availableNew=4, dailyQuotaRemaining=2)
    expect(body.data.items.map((i: { id: string }) => i.id)).toEqual([
      dueCardId.toString(),
      newCardId.toString(),
    ]);
    expect(body.data.dueRemaining).toBe(0);
    expect(body.data.newRemaining).toBe(1); // 2 allowed today - 1 returned = 1
  });

  it("reviews a card with SM-2, rejects out-of-window reviewedAt, and is idempotent on clientReviewId", async () => {
    const student = mockAuthUser("student");
    const vocabId = new mongoose.Types.ObjectId();
    const clientReviewId = randomUUID();

    // Reject future > 5m
    const futureRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}/review`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quality: 4,
        reviewedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        clientReviewId,
      }),
    });
    expect(futureRes.status).toBe(400);

    // Reject older than 7 days
    const staleRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}/review`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quality: 4,
        reviewedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
        clientReviewId,
      }),
    });
    expect(staleRes.status).toBe(400);

    const initialVocab = {
      _id: vocabId,
      userId: student.id,
      key: "resilient",
      word: "Resilient",
      meaningVi: "kiên cường",
      examples: [],
      synonyms: [],
      antonyms: [],
      tags: [],
      sources: [],
      srs: {
        repetitions: 1,
        interval: 1,
        easeFactor: 2.5,
        nextReviewAt: new Date("2026-12-06T00:00:00.000Z"),
        lastReviewedAt: new Date("2026-12-05T00:00:00.000Z"),
        lapses: 0,
      },
      status: "learning",
      archivedAt: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-05T00:00:00.000Z"),
    };

    const updatedVocab = {
      ...initialVocab,
      srs: {
        repetitions: 2,
        interval: 6,
        easeFactor: 2.5,
        nextReviewAt: new Date(Date.now() + 6 * 1440 * 60_000),
        lastReviewedAt: new Date(),
        lapses: 0,
      },
    };

    vi.spyOn(UserVocabularyModel, "findOne").mockImplementationOnce((() =>
      makeChainableQuery(initialVocab)
    ) as never);
    vi.spyOn(VocabularyReviewLogModel, "findOne").mockImplementationOnce((() =>
      makeChainableQuery(null)
    ) as never);
    const logCreateSpy = vi
      .spyOn(VocabularyReviewLogModel, "create")
      .mockResolvedValueOnce({} as never);
    const updateSpy = vi
      .spyOn(UserVocabularyModel, "findOneAndUpdate")
      .mockImplementationOnce((() => makeChainableQuery(updatedVocab)) as never);

    const okRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}/review`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quality: 4,
        reviewedAt: new Date().toISOString(),
        clientReviewId,
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.data.item.srs.interval).toBe(6);
    expect(okBody.data.item.srs.repetitions).toBe(2);
    expect(okBody.data.nextIntervals["1"].minutes).toBe(10);
    expect(okBody.data.nextIntervals["4"].interval).toBe(15);
    expect(logCreateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Retry with same clientReviewId -> idempotent, no extra create or update
    vi.spyOn(UserVocabularyModel, "findOne").mockImplementationOnce((() =>
      makeChainableQuery(updatedVocab)
    ) as never);
    vi.spyOn(VocabularyReviewLogModel, "findOne").mockImplementationOnce((() =>
      makeChainableQuery({ _id: new mongoose.Types.ObjectId(), clientReviewId })
    ) as never);

    const retryRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}/review`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quality: 4,
        reviewedAt: new Date().toISOString(),
        clientReviewId,
      }),
    });
    expect(retryRes.status).toBe(200);
    expect(logCreateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks deleteMedia when media is referenced by UserVocabulary audioMediaId/imageMediaId", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const mediaId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(mediaId),
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/audio/vocab.mp3",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    const vocabExists = vi
      .spyOn(UserVocabularyModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(JSON.stringify(vocabExists.mock.calls[0]?.[0])).toContain("audioMediaId");
    expect(JSON.stringify(vocabExists.mock.calls[0]?.[0])).toContain("imageMediaId");
  });

  it("bulk-saves cards idempotently via POST /bulk returning { created, existed }", async () => {
    const student = mockAuthUser("student");
    const examId = new mongoose.Types.ObjectId();
    const card1Id = new mongoose.Types.ObjectId();
    const card2Id = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: examId,
      status: "published",
      kind: "practice",
      lessonContent: {
        preVocabulary: {
          cards: [
            { _id: card1Id, word: "Resilient", meaning: "kiên cường" },
            { _id: card2Id, word: "Alleviate", meaning: "làm dịu" },
          ],
        },
      },
    };

    vi.spyOn(ExamModel, "findById").mockImplementationOnce((() =>
      makeChainableQuery(examDoc)
    ) as never);

    const existingDoc = {
      _id: new mongoose.Types.ObjectId(),
      userId: student.id,
      key: "alleviate",
      word: "Alleviate",
      meaningVi: "làm dịu",
      tags: [],
      sources: [],
      save: vi.fn().mockResolvedValue(undefined),
    };

    vi.spyOn(UserVocabularyModel, "findOne")
      .mockResolvedValueOnce(null as never) // card1 is new
      .mockResolvedValueOnce(existingDoc as never); // card2 already exists
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValueOnce(5 as never);
    vi.spyOn(UserVocabularyModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    const res = await fetch(`${baseUrl}/api/vocabulary/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: { type: "exam_card", examId: examId.toString() },
        cardIds: [card1Id.toString(), card2Id.toString(), card1Id.toString()],
      }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ created: 1, existed: 1 });
  });

  it("lists vocabulary with filters, sort, pagination, and presigned media URLs", async () => {
    const student = mockAuthUser("student");
    const imgId = new mongoose.Types.ObjectId();
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      userId: student.id,
      key: "resilient",
      word: "Resilient",
      meaningVi: "kiên cường",
      examples: [],
      synonyms: [],
      antonyms: [],
      imageMediaId: imgId,
      tags: ["ielts"],
      sources: [],
      srs: {
        repetitions: 1,
        interval: 6,
        easeFactor: 2.5,
        nextReviewAt: new Date("2026-12-10T00:00:00.000Z"),
        lastReviewedAt: new Date("2026-12-04T00:00:00.000Z"),
        lapses: 0,
      },
      status: "learning",
      archivedAt: null,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-04T00:00:00.000Z"),
    };

    let capturedFilter: Record<string, unknown> | undefined;
    let capturedSort: Record<string, unknown> | undefined;
    vi.spyOn(UserVocabularyModel, "find").mockImplementationOnce(((filter: unknown) => {
      capturedFilter = filter as Record<string, unknown>;
      const q = makeChainableQuery([doc]);
      q.sort = vi.fn().mockImplementation((s: unknown) => {
        capturedSort = s as Record<string, unknown>;
        return q;
      });
      return q;
    }) as never);
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(MediaModel, "find").mockImplementationOnce((() =>
      makeChainableQuery([{ _id: imgId, key: "uploads/image/resilient.png" }])
    ) as never);

    const res = await fetch(
      `${baseUrl}/api/vocabulary?status=learning&tag=IELTS&search=resil&sort=alpha&page=1&limit=10`,
      { headers: { Authorization: `Bearer ${student.token}` } }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(capturedFilter?.tags).toBe("ielts");
    expect(capturedFilter?.status).toBe("learning");
    expect(capturedSort).toEqual({ key: 1, _id: 1 });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].imageUrl).toBe("https://cdn.example.com/signed");
    expect(body.data.pagination).toEqual({
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
  });

  it("returns tag counts via GET /tags, updates via PATCH /:id, and deletes via DELETE /:id", async () => {
    const student = mockAuthUser("student");
    const vocabId = new mongoose.Types.ObjectId();

    vi.spyOn(UserVocabularyModel, "aggregate").mockResolvedValueOnce([
      { tag: "ielts", count: 5 },
      { tag: "academic", count: 2 },
    ] as never);

    const tagsRes = await fetch(`${baseUrl}/api/vocabulary/tags`, {
      headers: { Authorization: `Bearer ${student.token}` },
    });
    expect(tagsRes.status).toBe(200);
    expect((await tagsRes.json()).data).toEqual({
      items: [
        { tag: "ielts", count: 5 },
        { tag: "academic", count: 2 },
      ],
    });

    const archivedDoc = {
      _id: vocabId,
      userId: student.id,
      key: "mitigate",
      word: "Mitigate",
      meaningVi: "giảm thiểu",
      examples: ["Reduce impact"],
      synonyms: [],
      antonyms: [],
      tags: ["writing"],
      note: "updated note",
      sources: [],
      srs: {
        repetitions: 3,
        interval: 25,
        easeFactor: 2.5,
        nextReviewAt: new Date("2027-01-01T00:00:00.000Z"),
        lastReviewedAt: new Date("2026-12-07T00:00:00.000Z"),
        lapses: 0,
      },
      status: "mastered",
      archivedAt: new Date("2026-12-07T01:00:00.000Z"),
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-07T01:00:00.000Z"),
    };

    vi.spyOn(UserVocabularyModel, "findOneAndUpdate").mockImplementationOnce((() =>
      makeChainableQuery(archivedDoc)
    ) as never);

    const patchRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${student.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        meaningVi: "giảm thiểu",
        tags: ["Writing"],
        note: "updated note",
        archived: true,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.data.item.status).toBe("archived");
    expect(patchBody.data.item.note).toBe("updated note");

    vi.spyOn(UserVocabularyModel, "findOneAndDelete").mockResolvedValueOnce(
      archivedDoc as never
    );
    const delRes = await fetch(`${baseUrl}/api/vocabulary/${vocabId.toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${student.token}` },
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).data).toEqual({
      message: "Đã xóa từ khỏi sổ.",
    });

    vi.spyOn(UserVocabularyModel, "findOneAndDelete").mockResolvedValueOnce(null as never);
    const notFoundDel = await fetch(
      `${baseUrl}/api/vocabulary/${new mongoose.Types.ObjectId().toString()}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${student.token}` },
      }
    );
    expect(notFoundDel.status).toBe(404);
  });
});
