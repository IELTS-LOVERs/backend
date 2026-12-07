import { z } from "zod";
import { normalizeLexeme } from "../../common/utils/lexeme.util.js";
import { DICTIONARY_DIRS } from "./dictionary-lexicon.model.js";

export const DictionaryDirEnum = z.enum(DICTIONARY_DIRS);

export const LookupQuerySchema = z.object({
  query: z.object({
    q: z
      .string()
      .trim()
      .min(1, "Từ khóa tra cứu không được để trống.")
      .max(60, "Từ khóa tra cứu tối đa 60 ký tự.")
      .refine(
        (val) => val.split(/\s+/).filter(Boolean).length <= 3,
        "Tra nhanh chỉ hỗ trợ tối đa 3 từ."
      )
      .refine(
        (val) => normalizeLexeme(val).length > 0,
        "Từ khóa tra cứu không hợp lệ."
      ),
    dir: DictionaryDirEnum.default("en-vi"),
  }),
});

export const TranslateBodySchema = z.object({
  body: z.object({
    text: z
      .string()
      .trim()
      .min(1, "Nội dung cần dịch không được để trống.")
      .max(500, "Nội dung cần dịch tối đa 500 ký tự."),
    context: z
      .string()
      .trim()
      .max(1000, "Ngữ cảnh tối đa 1000 ký tự.")
      .optional(),
    dir: DictionaryDirEnum.default("en-vi"),
  }),
});

export type LookupQuery = z.infer<typeof LookupQuerySchema>["query"];
export type TranslateBody = z.infer<typeof TranslateBodySchema>["body"];
