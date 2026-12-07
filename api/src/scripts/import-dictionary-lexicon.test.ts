import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictionaryLexiconModel } from "../modules/dictionary/dictionary-lexicon.model.js";
import { importDictionaryLexicon } from "./import-dictionary-lexicon.js";

const tempDirs: string[] = [];

async function makeTempJsonl(lines: string[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kaikki-test-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "sample.jsonl");
  await fs.writeFile(filePath, lines.join("\n"), "utf8");
  return filePath;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((d) => fs.rm(d, { recursive: true, force: true }))
  );
});

describe("importDictionaryLexicon", () => {
  it("streams Kaikki JSONL, merges POS entries for the same word, maps IPA/senses/forms/synonyms, and bulk-upserts with ordered:false", async () => {
    const line1 = JSON.stringify({
      word: "Study",
      pos: "noun",
      sounds: [
        { ipa: "/ˈstʌd.i/", tags: ["Received-Pronunciation"] },
        { ipa: "/ˈstʌdi/", tags: ["General-American"] },
      ],
      senses: [
        {
          glosses: ["Mental effort to acquire knowledge."],
          examples: [{ text: "She devoted hours to study." }],
          translations: [{ code: "vi", word: "sự học tập" }],
        },
      ],
      forms: [{ form: "studies" }],
      synonyms: [{ word: "learning" }],
      antonyms: [{ word: "ignorance" }],
    });

    const line2 = JSON.stringify({
      word: "study",
      pos: "verb",
      senses: [
        {
          glosses: ["To revise/acquire knowledge.", "To learn about a subject."],
          examples: [{ text: "He studies medicine." }],
          translations: [{ lang_code: "vi", word: "học, nghiên cứu" }],
        },
      ],
      forms: [{ form: "studied" }, { form: "studying" }],
      synonyms: [{ word: "research" }],
    });

    const malformed = "{not valid json";

    const filePath = await makeTempJsonl([line1, malformed, line2]);

    const bulkWriteSpy = vi.spyOn(DictionaryLexiconModel, "bulkWrite").mockResolvedValue({
      upsertedCount: 4,
      modifiedCount: 0,
    } as never);

    const result = await importDictionaryLexicon({
      filePath,
      dir: "en-vi",
      sourceName: "Wiktionary (Kaikki)",
      license: "CC BY-SA 3.0 / GFDL",
    });

    expect(result.processed).toBe(2);
    expect(result.skipped).toBe(1);
    expect(bulkWriteSpy).toHaveBeenCalledTimes(1);

    const [ops, options] = bulkWriteSpy.mock.calls[0] as [
      Array<{ updateOne: { filter: Record<string, unknown>; update: Record<string, unknown>; upsert: boolean } }>,
      { ordered: boolean },
    ];
    expect(options).toEqual({ ordered: false });

    const studyOp = ops.find((op) => op.updateOne.filter.key === "study" && op.updateOne.update.$set);
    expect(studyOp).toBeDefined();
    const setPayload = studyOp!.updateOne.update.$set as {
      headword: string;
      ipa?: { uk?: string; us?: string };
      senses: Array<{ pos?: string; meaningEn?: string; meaningVi?: string; examples?: string[] }>;
      forms: string[];
      synonyms: string[];
      antonyms: string[];
      source: { name: string; license: string };
    };
    expect(setPayload.ipa).toEqual({ uk: "/ˈstʌd.i/", us: "/ˈstʌdi/" });
    expect(setPayload.senses).toHaveLength(2);
    expect(setPayload.senses[0]).toMatchObject({
      pos: "noun",
      meaningEn: "Mental effort to acquire knowledge.",
      meaningVi: "sự học tập",
      examples: ["She devoted hours to study."],
    });
    expect(setPayload.senses[1]).toMatchObject({
      pos: "verb",
      meaningEn: "To learn about a subject.",
      meaningVi: "học, nghiên cứu",
    });
    expect(setPayload.forms).toEqual(["studies", "studied", "studying"]);
    expect(setPayload.synonyms).toEqual(["learning", "research"]);
    expect(setPayload.antonyms).toEqual(["ignorance"]);
    expect(setPayload.source).toEqual({
      name: "Wiktionary (Kaikki)",
      license: "CC BY-SA 3.0 / GFDL",
    });

    const studiesRedirectOp = ops.find((op) => op.updateOne.filter.key === "studies");
    expect(studiesRedirectOp).toBeDefined();
    expect(studiesRedirectOp!.updateOne.update.$setOnInsert).toMatchObject({
      key: "studies",
      dir: "en-vi",
      lemmaKey: "study",
    });
  });

  it("caps senses at 12 and respects limit option", async () => {
    const manySenses = Array.from({ length: 16 }, (_, i) => ({
      glosses: [`Meaning ${i + 1}`],
    }));
    const line1 = JSON.stringify({ word: "set", pos: "verb", senses: manySenses });
    const line2 = JSON.stringify({ word: "run", pos: "verb", senses: [{ glosses: ["To move fast"] }] });
    const filePath = await makeTempJsonl([line1, line2]);

    const bulkWriteSpy = vi.spyOn(DictionaryLexiconModel, "bulkWrite").mockResolvedValue({
      upsertedCount: 1,
      modifiedCount: 0,
    } as never);

    const result = await importDictionaryLexicon({
      filePath,
      dir: "en-vi",
      sourceName: "Wiktionary (Kaikki)",
      license: "CC BY-SA 3.0 / GFDL",
      limit: 1,
    });

    expect(result.processed).toBe(1);
    const ops = bulkWriteSpy.mock.calls[0][0] as Array<{
      updateOne: { update: { $set?: { senses: unknown[] } } };
    }>;
    expect(ops[0].updateOne.update.$set?.senses).toHaveLength(12);
  });
});
