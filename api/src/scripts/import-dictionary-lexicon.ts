import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { normalizeLexeme } from "../common/utils/lexeme.util.js";
import { connectDB, disconnectDB } from "../config/database.js";
import {
  DICTIONARY_DIRS,
  DictionaryLexiconModel,
  type DictionaryDir,
  type IDictionaryIpa,
  type IDictionarySense,
} from "../modules/dictionary/dictionary-lexicon.model.js";

interface KaikkiSound {
  ipa?: string;
  tags?: string[];
}

interface KaikkiExample {
  text?: string;
}

interface KaikkiTranslation {
  code?: string;
  lang_code?: string;
  word?: string;
  sense?: string;
}

interface KaikkiSense {
  glosses?: string[];
  raw_glosses?: string[];
  examples?: KaikkiExample[];
  translations?: KaikkiTranslation[];
  synonyms?: Array<{ word?: string }>;
  antonyms?: Array<{ word?: string }>;
}

interface KaikkiForm {
  form?: string;
  tags?: string[];
}

interface KaikkiEntry {
  word?: string;
  pos?: string;
  sounds?: KaikkiSound[];
  senses?: KaikkiSense[];
  translations?: KaikkiTranslation[];
  forms?: KaikkiForm[];
  synonyms?: Array<{ word?: string }>;
  antonyms?: Array<{ word?: string }>;
}

interface AggregatedLexiconRecord {
  key: string;
  dir: DictionaryDir;
  headword: string;
  ipa: IDictionaryIpa;
  senses: IDictionarySense[];
  synonyms: string[];
  antonyms: string[];
  forms: Array<{ key: string; raw: string }>;
}

export interface ImportDictionaryLexiconOptions {
  filePath: string;
  dir: DictionaryDir;
  sourceName: string;
  license: string;
  limit?: number;
  batchSize?: number;
}

export interface ImportDictionaryLexiconResult {
  processed: number;
  upserted: number;
  modified: number;
  skipped: number;
}

const MAX_SENSES = 12;
const DEFAULT_BATCH_SIZE = 500;

function extractIpa(sounds: KaikkiSound[] | undefined): IDictionaryIpa {
  const ipa: IDictionaryIpa = {};
  if (!Array.isArray(sounds)) return ipa;

  let fallbackIpa: string | undefined;
  for (const s of sounds) {
    const val = s.ipa?.trim();
    if (!val) continue;
    if (!fallbackIpa) fallbackIpa = val;
    const tags = s.tags ?? [];
    if (!ipa.uk && (tags.includes("Received-Pronunciation") || tags.includes("UK") || tags.includes("British"))) {
      ipa.uk = val;
    }
    if (!ipa.us && (tags.includes("General-American") || tags.includes("US") || tags.includes("American"))) {
      ipa.us = val;
    }
  }

  if (!ipa.uk && !ipa.us && fallbackIpa) {
    ipa.uk = fallbackIpa;
  }

  return ipa;
}

function extractTranslationText(
  translations: KaikkiTranslation[] | undefined,
  targetCode: string
): string | undefined {
  if (!Array.isArray(translations)) return undefined;
  const words: string[] = [];
  const seen = new Set<string>();
  for (const t of translations) {
    const code = (t.code ?? t.lang_code)?.toLowerCase();
    if (code !== targetCode) continue;
    const w = t.word?.trim();
    if (!w) continue;
    const lower = w.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    words.push(w);
    if (words.length >= 4) break;
  }
  return words.length > 0 ? words.join(", ") : undefined;
}

function dedupeStrings(items: string[], max = 30): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function mergeIntoRecord(
  record: AggregatedLexiconRecord,
  entry: KaikkiEntry,
  dir: DictionaryDir
): void {
  const ipa = extractIpa(entry.sounds);
  if (!record.ipa.uk && ipa.uk) record.ipa.uk = ipa.uk;
  if (!record.ipa.us && ipa.us) record.ipa.us = ipa.us;

  const entryViFallback =
    dir === "en-vi" ? extractTranslationText(entry.translations, "vi") : undefined;

  const pos = entry.pos?.trim();
  for (const sense of entry.senses ?? []) {
    if (record.senses.length >= MAX_SENSES) break;

    const glosses = sense.glosses?.length ? sense.glosses : sense.raw_glosses;
    const gloss = glosses && glosses.length > 0 ? glosses[glosses.length - 1]?.trim() : undefined;
    const meaningVi =
      dir === "en-vi"
        ? extractTranslationText(sense.translations, "vi") ?? entryViFallback
        : gloss;
    const meaningEn = dir === "en-vi" ? gloss : extractTranslationText(sense.translations, "en") ?? gloss;
    const examples = dedupeStrings(
      (sense.examples ?? []).map((e) => e.text ?? ""),
      5
    );

    if (!meaningVi && !meaningEn) continue;

    record.senses.push({
      ...(pos ? { pos } : {}),
      ...(meaningVi ? { meaningVi } : {}),
      ...(meaningEn ? { meaningEn } : {}),
      ...(examples.length > 0 ? { examples } : {}),
    });

    for (const s of sense.synonyms ?? []) {
      if (s.word) record.synonyms.push(s.word);
    }
    for (const a of sense.antonyms ?? []) {
      if (a.word) record.antonyms.push(a.word);
    }
  }

  for (const s of entry.synonyms ?? []) {
    if (s.word) record.synonyms.push(s.word);
  }
  for (const a of entry.antonyms ?? []) {
    if (a.word) record.antonyms.push(a.word);
  }

  for (const f of entry.forms ?? []) {
    const raw = f.form?.trim();
    if (!raw) continue;
    const formKey = normalizeLexeme(raw);
    if (!formKey || formKey === record.key) continue;
    if (!record.forms.some((existing) => existing.key === formKey)) {
      record.forms.push({ key: formKey, raw });
    }
  }
}

async function flushBatch(
  records: Map<string, AggregatedLexiconRecord>,
  source: { name: string; license: string }
): Promise<{ upserted: number; modified: number }> {
  if (records.size === 0) return { upserted: 0, modified: 0 };

  const ops: Parameters<typeof DictionaryLexiconModel.bulkWrite>[0] = [];
  const emittedRedirects = new Set<string>();

  for (const rec of records.values()) {
    const ipaPayload: IDictionaryIpa | undefined =
      rec.ipa.uk || rec.ipa.us
        ? {
            ...(rec.ipa.uk ? { uk: rec.ipa.uk } : {}),
            ...(rec.ipa.us ? { us: rec.ipa.us } : {}),
          }
        : undefined;

    const formKeys = rec.forms.map((f) => f.key);
    const synonyms = dedupeStrings(rec.synonyms, 25);
    const antonyms = dedupeStrings(rec.antonyms, 25);

    ops.push({
      updateOne: {
        filter: { dir: rec.dir, key: rec.key },
        update: {
          $set: {
            key: rec.key,
            dir: rec.dir,
            headword: rec.headword,
            ...(ipaPayload ? { ipa: ipaPayload } : {}),
            senses: rec.senses.slice(0, MAX_SENSES),
            synonyms,
            antonyms,
            forms: formKeys,
            source,
          },
          $unset: { lemmaKey: "" },
        },
        upsert: true,
      },
    });

    for (const form of rec.forms) {
      if (records.has(form.key) || emittedRedirects.has(form.key)) continue;
      emittedRedirects.add(form.key);
      ops.push({
        updateOne: {
          filter: { dir: rec.dir, key: form.key },
          update: {
            $setOnInsert: {
              key: form.key,
              dir: rec.dir,
              headword: form.raw,
              lemmaKey: rec.key,
              senses: [],
              synonyms: [],
              antonyms: [],
              forms: [],
              source,
            },
          },
          upsert: true,
        },
      });
    }
  }

  const res = await DictionaryLexiconModel.bulkWrite(ops, { ordered: false });
  records.clear();

  return {
    upserted: res.upsertedCount ?? 0,
    modified: res.modifiedCount ?? 0,
  };
}

export async function importDictionaryLexicon(
  options: ImportDictionaryLexiconOptions
): Promise<ImportDictionaryLexiconResult> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const source = { name: options.sourceName, license: options.license };
  const stream = fs.createReadStream(options.filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  const pending = new Map<string, AggregatedLexiconRecord>();
  let processed = 0;
  let skipped = 0;
  let upserted = 0;
  let modified = 0;

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;

      if (options.limit !== undefined && processed >= options.limit) {
        break;
      }

      let entry: KaikkiEntry;
      try {
        entry = JSON.parse(line) as KaikkiEntry;
      } catch {
        skipped += 1;
        continue;
      }

      const headword = entry.word?.trim();
      const key = headword ? normalizeLexeme(headword) : "";
      if (!headword || !key) {
        skipped += 1;
        continue;
      }

      // If batch is full and we encounter a new key, flush previous records first
      // so consecutive same-word POS lines stay merged within the batch.
      if (pending.size >= batchSize && !pending.has(key)) {
        const res = await flushBatch(pending, source);
        upserted += res.upserted;
        modified += res.modified;
      }

      let rec = pending.get(key);
      if (!rec) {
        rec = {
          key,
          dir: options.dir,
          headword,
          ipa: {},
          senses: [],
          synonyms: [],
          antonyms: [],
          forms: [],
        };
        pending.set(key, rec);
      }

      mergeIntoRecord(rec, entry, options.dir);
      processed += 1;
    }

    if (pending.size > 0) {
      const res = await flushBatch(pending, source);
      upserted += res.upserted;
      modified += res.modified;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { processed, upserted, modified, skipped };
}

function parseCliArgs(argv: string[]): ImportDictionaryLexiconOptions {
  const getArg = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx === -1 || idx + 1 >= argv.length) return undefined;
    return argv[idx + 1];
  };

  const filePath = getArg("--file");
  const dir = getArg("--dir") as DictionaryDir | undefined;
  const sourceName = getArg("--source") ?? "Wiktionary (Kaikki)";
  const license = getArg("--license") ?? "CC BY-SA 3.0 / GFDL";
  const limitRaw = getArg("--limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;

  if (!filePath) {
    throw new Error("Thiếu tham số --file <path.jsonl>");
  }
  if (!dir || !DICTIONARY_DIRS.includes(dir)) {
    throw new Error("Thiếu hoặc sai tham số --dir (en-vi | vi-en)");
  }

  return {
    filePath,
    dir,
    sourceName,
    license,
    ...(limit !== undefined && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
  };
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  await connectDB();
  try {
    const result = await importDictionaryLexicon(options);
    console.log(
      `[import-dictionary-lexicon] Hoàn tất (${options.dir}): processed=${result.processed}, upserted=${result.upserted}, modified=${result.modified}, skipped=${result.skipped}`
    );
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[import-dictionary-lexicon] Thất bại:", error);
    process.exit(1);
  });
}
