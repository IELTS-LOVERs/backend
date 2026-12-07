import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { DictionaryCacheModel } from "./dictionary-cache.model.js";
import { DictionaryLexiconModel } from "./dictionary-lexicon.model.js";
import { dictionaryRoutes } from "./dictionary.routes.js";
import { lookupWord } from "./dictionary.service.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/dictionary", dictionaryRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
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
  opts: { accountTier?: "free" | "premium" } = {}
) {
  const id = new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => {
    return {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    } as never;
  }) as never);

  return { id, user, token: signAccessToken(user, sessionId) };
}

function mockCacheFindOne(doc: unknown) {
  return vi.spyOn(DictionaryCacheModel, "findOne").mockReturnValueOnce({
    lean: vi.fn().mockResolvedValueOnce(doc),
  } as never);
}

function mockLexiconFindOne(doc: unknown) {
  return vi.spyOn(DictionaryLexiconModel, "findOne").mockReturnValueOnce({
    lean: vi.fn().mockResolvedValueOnce(doc),
  } as never);
}

function mockLexiconFind(docs: unknown[]) {
  return vi.spyOn(DictionaryLexiconModel, "find").mockReturnValueOnce({
    limit: vi.fn().mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(docs),
    }),
  } as never);
}

describe("GET /api/dictionary/lookup & lookupWord", () => {
  const originalEnablePremium = env.ENABLE_PREMIUM_TIERS;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    invalidateAuthUserCache();
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = originalEnablePremium;
  });

  it("rejects unauthenticated requests with 401", async () => {
    const res = await fetch(`${baseUrl}/api/dictionary/lookup?q=mitigate`);
    expect(res.status).toBe(401);
  });

  it("returns 403 PREMIUM_REQUIRED for free students when ENABLE_PREMIUM_TIERS=true", async () => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    const { token } = mockAuthUser("student", { accountTier: "free" });

    const res = await fetch(`${baseUrl}/api/dictionary/lookup?q=mitigate`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as { success: boolean; error: { code: string } };

    expect(res.status).toBe(403);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("PREMIUM_REQUIRED");
  });

  it("returns 400 VALIDATION_ERROR when query has > 3 words or normalizes to empty", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });

    const tooManyWords = await fetch(
      `${baseUrl}/api/dictionary/lookup?q=${encodeURIComponent("one two three four")}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(tooManyWords.status).toBe(400);
    const body1 = (await tooManyWords.json()) as { error: { code: string } };
    expect(body1.error.code).toBe("VALIDATION_ERROR");

    const punctOnly = await fetch(
      `${baseUrl}/api/dictionary/lookup?q=${encodeURIComponent("...!!!")}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(punctOnly.status).toBe(400);
    const body2 = (await punctOnly.json()) as { error: { code: string } };
    expect(body2.error.code).toBe("VALIDATION_ERROR");
  });

  it("returns cached entry on DictionaryCache hit and increments hits without calling Lexicon or external API", async () => {
    const { token } = mockAuthUser("student", { accountTier: "premium" });
    const cacheId = new mongoose.Types.ObjectId();

    mockCacheFindOne({
      _id: cacheId,
      key: "mitigate",
      dir: "en-vi",
      kind: "word",
      source: "free_dictionary_api",
      hits: 2,
      expiresAt: new Date(Date.now() + 86_400_000),
      payload: {
        query: "mitigate",
        headword: "mitigate",
        dir: "en-vi",
        ipa: { uk: "/ˈmɪt.ɪ.ɡeɪt/" },
        senses: [{ pos: "verb", meaningVi: "giảm nhẹ", meaningEn: "to make less severe" }],
        source: "free_dictionary_api",
        attribution: "Nguồn: Wiktionary (Free Dictionary API) · CC BY-SA 3.0",
      },
    });
    const updateOneSpy = vi
      .spyOn(DictionaryCacheModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const lexSpy = vi.spyOn(DictionaryLexiconModel, "findOne");

    const res = await fetch(`${baseUrl}/api/dictionary/lookup?q=Mitigate!`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as {
      success: boolean;
      data: { headword: string; query: string; source: string; senses: Array<{ meaningVi?: string }> };
    };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.headword).toBe("mitigate");
    expect(body.data.query).toBe("Mitigate!");
    expect(body.data.source).toBe("free_dictionary_api");
    expect(updateOneSpy).toHaveBeenCalledWith({ _id: cacheId }, { $inc: { hits: 1 } });
    expect(lexSpy).not.toHaveBeenCalled();
  });

  it("resolves exact Lexicon hit with attribution", async () => {
    mockCacheFindOne(null);
    mockLexiconFindOne({
      key: "ubiquitous",
      dir: "en-vi",
      headword: "ubiquitous",
      ipa: { uk: "/juːˈbɪk.wɪ.təs/", us: "/juːˈbɪk.wɪ.təs/" },
      senses: [
        {
          pos: "adjective",
          meaningVi: "có mặt ở khắp nơi",
          meaningEn: "present, appearing, or found everywhere",
          examples: ["Mobile phones are now ubiquitous."],
        },
      ],
      synonyms: ["omnipresent", "pervasive"],
      antonyms: ["rare"],
      forms: [],
      source: { name: "Wiktionary (Kaikki)", license: "CC BY-SA 3.0 / GFDL" },
    });

    const result = await lookupWord({ q: "  Ubiquitous ", dir: "en-vi" });

    expect(result).toMatchObject({
      found: true,
      headword: "ubiquitous",
      dir: "en-vi",
      ipa: { uk: "/juːˈbɪk.wɪ.təs/", us: "/juːˈbɪk.wɪ.təs/" },
      synonyms: ["omnipresent", "pervasive"],
      antonyms: ["rare"],
      source: "lexicon",
      attribution: "Nguồn: Wiktionary (Kaikki) · CC BY-SA 3.0 / GFDL",
    });
  });

  it("resolves inflected forms via forms index and lemmaKey redirect", async () => {
    mockCacheFindOne(null);
    // Exact key "studies" -> redirect record pointing lemmaKey -> "study"
    mockLexiconFindOne({
      key: "studies",
      dir: "en-vi",
      headword: "studies",
      lemmaKey: "study",
      senses: [],
      synonyms: [],
      antonyms: [],
      forms: [],
      source: { name: "Wiktionary (Kaikki)", license: "CC BY-SA 3.0 / GFDL" },
    });
    // Follow-up lookup for lemmaKey "study"
    mockLexiconFindOne({
      key: "study",
      dir: "en-vi",
      headword: "study",
      ipa: { uk: "/ˈstʌd.i/", us: "/ˈstʌd.i/" },
      senses: [{ pos: "verb", meaningVi: "học tập, nghiên cứu", meaningEn: "to learn about a subject" }],
      synonyms: ["learn"],
      antonyms: [],
      forms: ["studies", "studied", "studying"],
      source: { name: "Wiktionary (Kaikki)", license: "CC BY-SA 3.0 / GFDL" },
    });

    const result = await lookupWord({ q: "studies", dir: "en-vi" });
    expect(result).toMatchObject({
      found: true,
      headword: "study",
      source: "lexicon",
    });
  });

  it("falls back to extractLemmas/forms match when no redirect record exists", async () => {
    mockCacheFindOne(null);
    mockLexiconFindOne(null); // exact { dir, key: "studied" } miss
    mockLexiconFindOne(null); // { dir, forms: "studied" } miss
    mockLexiconFind([
      {
        key: "study",
        dir: "en-vi",
        headword: "study",
        ipa: { uk: "/ˈstʌd.i/" },
        senses: [{ pos: "verb", meaningVi: "nghiên cứu" }],
        synonyms: [],
        antonyms: [],
        forms: [],
        source: { name: "Wiktionary (Kaikki)", license: "CC BY-SA 3.0 / GFDL" },
      },
    ]);

    const result = await lookupWord({ q: "studied", dir: "en-vi" });
    expect(result).toMatchObject({
      found: true,
      headword: "study",
      source: "lexicon",
    });
  });

  it("enriches partial Lexicon match with Free Dictionary API and caches for 90 days", async () => {
    mockCacheFindOne(null);
    mockLexiconFindOne({
      key: "mitigate",
      dir: "en-vi",
      headword: "mitigate",
      senses: [{ pos: "verb", meaningVi: "làm dịu, giảm nhẹ" }],
      synonyms: ["alleviate"],
      antonyms: [],
      forms: [],
      source: { name: "OpenEnVi", license: "CC BY-SA 4.0" },
    });

    const cacheWriteSpy = vi
      .spyOn(DictionaryCacheModel, "findOneAndUpdate")
      .mockResolvedValueOnce({} as never);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            word: "mitigate",
            phonetic: "/ˈmɪt.ɪ.ɡeɪt/",
            phonetics: [
              {
                text: "/ˈmɪt.ɪ.ɡeɪt/",
                audio: "https://api.dictionaryapi.dev/media/pronunciations/en/mitigate-uk.mp3",
              },
              {
                text: "/ˈmɪtɪɡeɪt/",
                audio: "https://api.dictionaryapi.dev/media/pronunciations/en/mitigate-us.mp3",
              },
            ],
            meanings: [
              {
                partOfSpeech: "verb",
                definitions: [
                  {
                    definition: "To reduce, lessen, or decrease.",
                    example: "Measures to mitigate climate risks.",
                  },
                ],
                synonyms: ["lessen"],
                antonyms: ["aggravate"],
              },
            ],
          },
        ]),
        { status: 200 }
      )
    );

    const result = await lookupWord({ q: "mitigate", dir: "en-vi" }, { fetchFn: fetchMock });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://api.dictionaryapi.dev/api/v2/entries/en/mitigate"
    );
    expect(result).toMatchObject({
      found: true,
      headword: "mitigate",
      ipa: { uk: "/ˈmɪt.ɪ.ɡeɪt/", us: "/ˈmɪtɪɡeɪt/" },
      audioUrl: "https://api.dictionaryapi.dev/media/pronunciations/en/mitigate-uk.mp3",
      source: "free_dictionary_api",
      attribution: "Nguồn: Wiktionary (Free Dictionary API) · CC BY-SA 3.0",
    });
    if ("senses" in result) {
      expect(result.senses.some((s) => s.meaningVi === "làm dịu, giảm nhẹ")).toBe(true);
      expect(result.senses.some((s) => s.meaningEn === "To reduce, lessen, or decrease.")).toBe(true);
    }

    expect(cacheWriteSpy).toHaveBeenCalledTimes(1);
    const updateArg = cacheWriteSpy.mock.calls[0][1] as {
      $set: { source: string; expiresAt: Date };
    };
    expect(updateArg.$set.source).toBe("free_dictionary_api");
    const ttlDays = (updateArg.$set.expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(ttlDays).toBeGreaterThan(89);
    expect(ttlDays).toBeLessThanOrEqual(90.1);
  });

  it("handles Free Dictionary API timeout/error gracefully: returns partial Lexicon match or found:false", async () => {
    // Case 1: no lexicon match + API timeout -> found: false
    mockCacheFindOne(null);
    mockLexiconFindOne(null);
    mockLexiconFindOne(null);
    mockLexiconFind([]);

    const timeoutFetch = vi.fn().mockRejectedValueOnce(new Error("The operation timed out"));
    const missResult = await lookupWord({ q: "nonexistentword", dir: "en-vi" }, { fetchFn: timeoutFetch });
    expect(missResult).toEqual({
      found: false,
      query: "nonexistentword",
      dir: "en-vi",
      suggestions: [],
    });

    // Case 2: partial lexicon match + API 404 -> returns partial lexicon entry
    mockCacheFindOne(null);
    mockLexiconFindOne({
      key: "mitigate",
      dir: "en-vi",
      headword: "mitigate",
      senses: [{ pos: "verb", meaningVi: "giảm nhẹ" }],
      synonyms: [],
      antonyms: [],
      forms: [],
      source: { name: "OpenEnVi", license: "CC BY-SA 4.0" },
    });
    const notFoundFetch = vi.fn().mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    const partialResult = await lookupWord({ q: "mitigate", dir: "en-vi" }, { fetchFn: notFoundFetch });
    expect(partialResult).toMatchObject({
      found: true,
      headword: "mitigate",
      source: "lexicon",
    });
  });

  it("does not call Free Dictionary API when dir is vi-en", async () => {
    mockCacheFindOne(null);
    mockLexiconFindOne(null);
    mockLexiconFindOne(null);
    mockLexiconFind([]);

    const fetchMock = vi.fn();
    const res = await lookupWord({ q: "học tập", dir: "vi-en" }, { fetchFn: fetchMock });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({
      found: false,
      query: "học tập",
      dir: "vi-en",
      suggestions: [],
    });
  });
});
