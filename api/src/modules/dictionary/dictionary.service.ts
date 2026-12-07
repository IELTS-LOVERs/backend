import { createHash } from "node:crypto";
import { BadRequestError, ServiceUnavailableError } from "../../common/errors/AppError.js";
import { extractLemmas, normalizeLexeme } from "../../common/utils/lexeme.util.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { chatJson } from "../ai-gateway/ai-json.js";
import { aiQuotaService } from "../ai-gateway/ai-quota.service.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { getPrompt } from "../ai-gateway/prompt-registry.js";
import {
  DictionaryCacheModel,
  type DictionaryCacheSource,
} from "./dictionary-cache.model.js";
import {
  DictionaryLexiconModel,
  type DictionaryDir,
  type IDictionaryIpa,
  type IDictionaryLexicon,
  type IDictionarySense,
} from "./dictionary-lexicon.model.js";

const FREE_DICT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const AI_PHRASE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const FREE_DICT_TIMEOUT_MS = 3000;
const FREE_DICT_ATTRIBUTION = "Nguồn: Wiktionary (Free Dictionary API) · CC BY-SA 3.0";

export interface DictionarySenseDto {
  pos?: string;
  meaningVi?: string;
  meaningEn?: string;
  examples?: string[];
}

export interface DictionaryEntryDto {
  found: true;
  query: string;
  headword: string;
  dir: DictionaryDir;
  ipa?: IDictionaryIpa;
  audioUrl?: string | null;
  senses: DictionarySenseDto[];
  synonyms?: string[];
  antonyms?: string[];
  translation?: string;
  notesVi?: string;
  source: DictionaryCacheSource;
  attribution?: string;
}

export interface DictionaryNotFoundDto {
  found: false;
  query: string;
  dir: DictionaryDir;
  suggestions: string[];
}

export type DictionaryLookupResult = DictionaryEntryDto | DictionaryNotFoundDto;

interface FreeDictionaryPhonetic {
  text?: string;
  audio?: string;
}

interface FreeDictionaryDefinition {
  definition?: string;
  example?: string;
  synonyms?: string[];
  antonyms?: string[];
}

interface FreeDictionaryMeaning {
  partOfSpeech?: string;
  definitions?: FreeDictionaryDefinition[];
  synonyms?: string[];
  antonyms?: string[];
}

interface FreeDictionaryEntry {
  word?: string;
  phonetic?: string;
  phonetics?: FreeDictionaryPhonetic[];
  meanings?: FreeDictionaryMeaning[];
}

type LeanLexiconDoc = Pick<
  IDictionaryLexicon,
  | "key"
  | "dir"
  | "headword"
  | "ipa"
  | "senses"
  | "synonyms"
  | "antonyms"
  | "forms"
  | "lemmaKey"
  | "source"
>;

function isNotExpired(expiresAt?: Date | string | null): boolean {
  if (!expiresAt) return true;
  const ms = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  return Number.isFinite(ms) && ms > Date.now();
}

function dedupeStrings(items: Array<string | undefined | null>, max = 20): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item?.trim();
    if (!trimmed) continue;
    const lowered = trimmed.toLowerCase();
    if (seen.has(lowered)) continue;
    seen.add(lowered);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function formatAttribution(source?: { name?: string; license?: string }): string | undefined {
  if (!source?.name || !source?.license) return undefined;
  return `Nguồn: ${source.name} · ${source.license}`;
}

function mapLexiconToDto(lex: LeanLexiconDoc, query: string): DictionaryEntryDto {
  const attribution = formatAttribution(lex.source);
  return {
    found: true,
    query,
    headword: lex.headword,
    dir: lex.dir,
    ...(lex.ipa && (lex.ipa.uk || lex.ipa.us) ? { ipa: lex.ipa } : {}),
    senses: (lex.senses ?? []).slice(0, 12).map((s: IDictionarySense) => ({
      ...(s.pos ? { pos: s.pos } : {}),
      ...(s.meaningVi ? { meaningVi: s.meaningVi } : {}),
      ...(s.meaningEn ? { meaningEn: s.meaningEn } : {}),
      ...(s.examples && s.examples.length > 0 ? { examples: s.examples } : {}),
    })),
    ...(lex.synonyms && lex.synonyms.length > 0 ? { synonyms: lex.synonyms } : {}),
    ...(lex.antonyms && lex.antonyms.length > 0 ? { antonyms: lex.antonyms } : {}),
    source: "lexicon",
    ...(attribution ? { attribution } : {}),
  };
}

async function resolveLemmaTarget(
  doc: LeanLexiconDoc | null,
  dir: DictionaryDir
): Promise<LeanLexiconDoc | null> {
  if (!doc) return null;
  if (!doc.lemmaKey || doc.lemmaKey === doc.key) return doc;
  const target = (await DictionaryLexiconModel.findOne({
    dir,
    key: doc.lemmaKey,
  }).lean()) as LeanLexiconDoc | null;
  return target ?? doc;
}

async function findLexiconMatch(
  key: string,
  dir: DictionaryDir
): Promise<LeanLexiconDoc | null> {
  const exact = (await DictionaryLexiconModel.findOne({ dir, key }).lean()) as LeanLexiconDoc | null;
  if (exact) {
    return resolveLemmaTarget(exact, dir);
  }

  const byForm = (await DictionaryLexiconModel.findOne({
    dir,
    forms: key,
  }).lean()) as LeanLexiconDoc | null;
  if (byForm) {
    return resolveLemmaTarget(byForm, dir);
  }

  const lemmaCandidates = extractLemmas(key);
  if (lemmaCandidates.length === 0) return null;

  const candidates = (await DictionaryLexiconModel.find({
    dir,
    $or: [{ key: { $in: lemmaCandidates } }, { forms: { $in: lemmaCandidates } }],
  })
    .limit(10)
    .lean()) as LeanLexiconDoc[];

  if (candidates.length === 0) return null;

  for (const lemma of lemmaCandidates) {
    const keyMatch = candidates.find((c) => c.key === lemma);
    if (keyMatch) return resolveLemmaTarget(keyMatch, dir);
    const formMatch = candidates.find((c) => Array.isArray(c.forms) && c.forms.includes(lemma));
    if (formMatch) return resolveLemmaTarget(formMatch, dir);
  }

  return resolveLemmaTarget(candidates[0] ?? null, dir);
}

function parseFreeDictionaryResponse(
  entries: FreeDictionaryEntry[],
  fallbackKey: string
): {
  headword: string;
  ipa?: IDictionaryIpa;
  audioUrl: string | null;
  senses: DictionarySenseDto[];
  synonyms: string[];
  antonyms: string[];
} | null {
  const entry = entries[0];
  if (!entry) return null;

  let uk: string | undefined;
  let us: string | undefined;
  let fallbackText: string | undefined = entry.phonetic?.trim() || undefined;
  let audioUrl: string | null = null;

  for (const p of entry.phonetics ?? []) {
    const audio = p.audio?.trim();
    const text = p.text?.trim();
    if (text && !fallbackText) fallbackText = text;
    if (audio && !audioUrl) audioUrl = audio;

    const lowerAudio = audio?.toLowerCase() ?? "";
    if ((lowerAudio.endsWith("-uk.mp3") || lowerAudio.endsWith("-gb.mp3")) && text && !uk) {
      uk = text;
    } else if (lowerAudio.endsWith("-us.mp3") && text && !us) {
      us = text;
    }
  }

  if (!uk && !us && fallbackText) {
    uk = fallbackText;
  }

  const ipa: IDictionaryIpa | undefined =
    uk || us ? { ...(uk ? { uk } : {}), ...(us ? { us } : {}) } : undefined;

  const senses: DictionarySenseDto[] = [];
  const synonyms: string[] = [];
  const antonyms: string[] = [];

  for (const meaning of entry.meanings ?? []) {
    const pos = meaning.partOfSpeech?.trim();
    if (meaning.synonyms) synonyms.push(...meaning.synonyms);
    if (meaning.antonyms) antonyms.push(...meaning.antonyms);

    for (const def of meaning.definitions ?? []) {
      if (def.synonyms) synonyms.push(...def.synonyms);
      if (def.antonyms) antonyms.push(...def.antonyms);
      const meaningEn = def.definition?.trim();
      if (!meaningEn) continue;
      const example = def.example?.trim();
      senses.push({
        ...(pos ? { pos } : {}),
        meaningEn,
        ...(example ? { examples: [example] } : {}),
      });
      if (senses.length >= 12) break;
    }
    if (senses.length >= 12) break;
  }

  return {
    headword: entry.word?.trim() || fallbackKey,
    ipa,
    audioUrl,
    senses,
    synonyms: dedupeStrings(synonyms),
    antonyms: dedupeStrings(antonyms),
  };
}

function mergeLexiconAndFreeDict(
  query: string,
  lex: LeanLexiconDoc | null,
  freeDict: NonNullable<ReturnType<typeof parseFreeDictionaryResponse>>
): DictionaryEntryDto {
  const lexSenses = lex?.senses ?? [];
  const mergedSenses: DictionarySenseDto[] = [];
  const usedFreeIndexes = new Set<number>();

  for (const ls of lexSenses) {
    const posLower = ls.pos?.toLowerCase();
    const matchIdx = freeDict.senses.findIndex(
      (fs, idx) =>
        !usedFreeIndexes.has(idx) &&
        (!posLower || !fs.pos || fs.pos.toLowerCase() === posLower)
    );
    const matched = matchIdx >= 0 ? freeDict.senses[matchIdx] : undefined;
    if (matchIdx >= 0) usedFreeIndexes.add(matchIdx);

    const examples = dedupeStrings(
      [...(ls.examples ?? []), ...(matched?.examples ?? [])],
      5
    );
    mergedSenses.push({
      ...(ls.pos ?? matched?.pos ? { pos: ls.pos ?? matched?.pos } : {}),
      ...(ls.meaningVi ? { meaningVi: ls.meaningVi } : {}),
      ...(ls.meaningEn ?? matched?.meaningEn
        ? { meaningEn: ls.meaningEn ?? matched?.meaningEn }
        : {}),
      ...(examples.length > 0 ? { examples } : {}),
    });
    if (mergedSenses.length >= 12) break;
  }

  for (let i = 0; i < freeDict.senses.length && mergedSenses.length < 12; i += 1) {
    if (usedFreeIndexes.has(i)) continue;
    mergedSenses.push(freeDict.senses[i]);
  }

  const uk = freeDict.ipa?.uk ?? lex?.ipa?.uk;
  const us = freeDict.ipa?.us ?? lex?.ipa?.us;
  const ipa = uk || us ? { ...(uk ? { uk } : {}), ...(us ? { us } : {}) } : undefined;
  const synonyms = dedupeStrings([...(lex?.synonyms ?? []), ...freeDict.synonyms]);
  const antonyms = dedupeStrings([...(lex?.antonyms ?? []), ...freeDict.antonyms]);

  return {
    found: true,
    query,
    headword: lex?.headword || freeDict.headword,
    dir: lex?.dir ?? "en-vi",
    ...(ipa ? { ipa } : {}),
    audioUrl: freeDict.audioUrl,
    senses: mergedSenses,
    ...(synonyms.length > 0 ? { synonyms } : {}),
    ...(antonyms.length > 0 ? { antonyms } : {}),
    source: "free_dictionary_api",
    attribution: FREE_DICT_ATTRIBUTION,
  };
}

function incrementCacheHitNonBlocking(cacheId: unknown): void {
  if (!cacheId) return;
  DictionaryCacheModel.updateOne({ _id: cacheId }, { $inc: { hits: 1 } }).catch((err) => {
    logger.warn("dictionary.cache_hit_increment_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

export async function lookupWord(
  input: { q: string; dir?: DictionaryDir },
  deps: { fetchFn?: typeof fetch } = {}
): Promise<DictionaryLookupResult> {
  const dir: DictionaryDir = input.dir ?? "en-vi";
  const words = input.q.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) {
    throw new BadRequestError("VALIDATION_ERROR", "Từ khóa tra cứu phải từ 1 đến 3 từ.");
  }

  const key = normalizeLexeme(input.q);
  if (!key) {
    throw new BadRequestError("VALIDATION_ERROR", "Từ khóa tra cứu không hợp lệ.");
  }

  // 1. Check DictionaryCache (word)
  const cached = await DictionaryCacheModel.findOne({ dir, key, kind: "word" }).lean();
  if (cached && isNotExpired(cached.expiresAt)) {
    incrementCacheHitNonBlocking(cached._id);
    const payload = cached.payload as DictionaryEntryDto;
    return {
      ...payload,
      found: true,
      query: input.q,
    };
  }

  // 2. Check DictionaryLexicon (exact, forms, or lemma extraction)
  const lexDoc = await findLexiconMatch(key, dir);
  const lexEntry = lexDoc ? mapLexiconToDto(lexDoc, input.q) : null;

  const isSingleWord = !key.includes(" ");
  const hasIpa = Boolean(lexDoc?.ipa?.uk || lexDoc?.ipa?.us);
  const isCompleteLexicon = Boolean(
    lexDoc &&
      lexDoc.senses.length > 0 &&
      (dir !== "en-vi" || !isSingleWord || hasIpa)
  );

  if (isCompleteLexicon && lexEntry) {
    return lexEntry;
  }

  // 3. Free Dictionary API (only en-vi & single word)
  if (dir === "en-vi" && isSingleWord) {
    const fetchFn = deps.fetchFn ?? globalThis.fetch;
    const targetWord = lexDoc?.key ?? key;
    const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(targetWord)}`;

    try {
      const response = await fetchFn(url, { signal: AbortSignal.timeout(FREE_DICT_TIMEOUT_MS) });
      if (response.ok) {
        const raw = (await response.json()) as FreeDictionaryEntry[];
        const parsed = Array.isArray(raw) ? parseFreeDictionaryResponse(raw, targetWord) : null;
        if (parsed) {
          const merged = mergeLexiconAndFreeDict(input.q, lexDoc, parsed);
          const expiresAt = new Date(Date.now() + FREE_DICT_TTL_MS);

          try {
            await DictionaryCacheModel.findOneAndUpdate(
              { dir, key, kind: "word", contextHash: "" },
              {
                $set: {
                  source: "free_dictionary_api",
                  payload: merged,
                  expiresAt,
                },
                $setOnInsert: {
                  hits: 1,
                  createdAt: new Date(),
                },
              },
              { upsert: true }
            );
          } catch (cacheErr) {
            logger.warn("dictionary.cache_write_failed", {
              key,
              dir,
              error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
            });
          }

          return merged;
        }
      }
    } catch (err) {
      logger.warn("dictionary.free_api_failed", {
        key: targetWord,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (lexEntry) {
    return lexEntry;
  }

  return {
    found: false,
    query: input.q,
    dir,
    suggestions: [],
  };
}

export async function translatePhrase(
  userId: string,
  input: { text: string; context?: string; dir?: DictionaryDir }
): Promise<DictionaryEntryDto> {
  const dir: DictionaryDir = input.dir ?? "en-vi";

  if (!env.AI_FEATURES_ENABLED || !env.OPENROUTER_API_KEY) {
    throw new ServiceUnavailableError(
      "AI_DISABLED",
      "Tính năng dịch ngữ cảnh AI hiện đang tắt."
    );
  }

  const settings = await getAiSettings();
  if (settings.featureToggles?.dictionary_ai === false) {
    throw new ServiceUnavailableError(
      "AI_DISABLED",
      "Tính năng dịch ngữ cảnh AI hiện đang tắt."
    );
  }

  const normalized = normalizeLexeme(input.text);
  const key = normalized || input.text.trim().toLowerCase();
  if (!key) {
    throw new BadRequestError("VALIDATION_ERROR", "Nội dung cần dịch không được để trống.");
  }

  const normalizedContext = normalizeLexeme(input.context ?? "");
  const contextHash = createHash("sha256")
    .update(normalizedContext)
    .digest("hex")
    .slice(0, 8);

  const cached = await DictionaryCacheModel.findOne({
    dir,
    key,
    kind: "phrase",
    contextHash,
  }).lean();

  if (cached && isNotExpired(cached.expiresAt)) {
    incrementCacheHitNonBlocking(cached._id);
    const payload = cached.payload as DictionaryEntryDto;
    return {
      ...payload,
      found: true,
      query: input.text,
    };
  }

  const { reservationId } = await aiQuotaService.reserve(userId, "dictionary_ai");

  try {
    const prompt = getPrompt("dictionary.phrase.v1");
    const aiResult = await chatJson({
      feature: prompt.feature,
      promptKey: prompt.key,
      promptVersion: prompt.version,
      system: prompt.system(settings),
      user: prompt.user({
        phrase: input.text,
        contextSentence: input.context,
        dir,
      }),
      schema: prompt.schema,
      maxTokens: prompt.maxTokens,
      userId,
    });

    const data = aiResult.data;
    const translation = data.translation?.trim() || data.meaningVi;
    const entry: DictionaryEntryDto = {
      found: true,
      query: input.text,
      headword: data.phrase || input.text.trim(),
      dir,
      senses: [
        {
          ...(data.partOfSpeech ? { pos: data.partOfSpeech } : {}),
          meaningVi: data.meaningVi,
          ...(data.meaningEn ? { meaningEn: data.meaningEn } : {}),
          ...(data.examples.length > 0 ? { examples: data.examples } : {}),
        },
      ],
      translation,
      ...(data.notesVi ? { notesVi: data.notesVi } : {}),
      source: "ai",
    };

    await aiQuotaService.commit(reservationId);

    const expiresAt = new Date(Date.now() + AI_PHRASE_TTL_MS);
    DictionaryCacheModel.findOneAndUpdate(
      { dir, key, kind: "phrase", contextHash },
      {
        $set: {
          source: "ai",
          payload: entry,
          expiresAt,
        },
        $setOnInsert: {
          hits: 1,
          createdAt: new Date(),
        },
      },
      { upsert: true }
    ).catch((err) => {
      logger.warn("dictionary.ai_cache_write_failed", {
        key,
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    return entry;
  } catch (error) {
    await aiQuotaService.release(reservationId);
    throw error;
  }
}
