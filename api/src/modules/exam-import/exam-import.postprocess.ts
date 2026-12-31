import { BadRequestError } from "../../common/errors/AppError.js";
import { isOpenEndedSkill } from "../../common/utils/exam-points.util.js";
import { normalizeExamSectionNumbering } from "../exams/exam-numbering.js";
import {
  CreateExamSchema,
  QuestionGroupConfigObjectSchema,
  WRITING_TASK1_TYPES,
  WRITING_TASK2_TYPES,
  type CreateExamBody,
} from "../exams/exam.validation.js";
import type { ImportStructureOutput } from "../ai-gateway/prompt-registry.js";
import type { QuestionGroupType, SkillType } from "../questions/question.model.js";
import {
  EXAM_IMPORT_WARNING_CODES,
  type ExamImportWarningCode,
  type IExamImportHints,
  type IExamImportWarning,
} from "./exam-import-job.model.js";
import {
  buildExplanationRichDoc,
  htmlToRichDoc,
  plainTextToRichDoc,
} from "./exam-import.richdoc.js";

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const WARNING_CODE_SET = new Set<string>(EXAM_IMPORT_WARNING_CODES);
const TASK1_TYPE_SET = new Set<string>(WRITING_TASK1_TYPES);
const TASK2_TYPE_SET = new Set<string>(WRITING_TASK2_TYPES);

export function inferMaxWordsFromText(wordLimitText?: string | null): number | undefined {
  if (!wordLimitText || typeof wordLimitText !== "string") return undefined;
  const text = wordLimitText.trim();
  if (!text) return undefined;

  const digitMatch = text.match(
    /\b(?:no\s+more\s+than|up\s+to|maximum\s+of|max(?:imum)?)\s+(\d+)\s+words?\b|\b(\d+)\s+words?\s+only\b/i
  );
  if (digitMatch) {
    const val = Number.parseInt(digitMatch[1] ?? digitMatch[2], 10);
    if (Number.isInteger(val) && val >= 1 && val <= 20) return val;
  }

  const wordMatch = text.match(
    /\b(?:no\s+more\s+than\s+|up\s+to\s+)?(one|two|three|four|five|six|seven|eight|nine|ten)\s+words?\b/i
  );
  if (wordMatch) {
    return NUMBER_WORDS[wordMatch[1].toLowerCase()];
  }

  return undefined;
}

function expandInlineSlashTokens(text: string): string[] {
  const tokens = text.trim().split(/\s+/);
  let variants: string[][] = [[]];

  for (const token of tokens) {
    // Keep pure dates / fractions like 19/05/2024 or 1/2 untouched
    const isWordSlash = /^[a-zA-Z'-]+(?:\/[a-zA-Z'-]+)+$/.test(token);
    if (!isWordSlash) {
      variants = variants.map((v) => [...v, token]);
      continue;
    }

    const parts = token.split("/").filter(Boolean);
    const next: string[][] = [];
    for (const prefix of variants) {
      for (const part of parts) {
        if (next.length >= 8) break;
        next.push([...prefix, part]);
      }
      if (next.length >= 8) break;
    }
    variants = next;
  }

  return variants.map((v) => v.join(" ").replace(/\s+/g, " ").trim()).filter(Boolean);
}

function expandOptionalParens(text: string): string[] {
  const parenRe = /\(([^()]+)\)/;
  let results = [text];

  for (let round = 0; round < 3; round += 1) {
    let changed = false;
    const next: string[] = [];

    for (const candidate of results) {
      const match = candidate.match(parenRe);
      if (!match || match.index === undefined) {
        next.push(candidate);
        continue;
      }
      changed = true;
      const before = candidate.slice(0, match.index);
      const inner = match[1];
      const after = candidate.slice(match.index + match[0].length);

      next.push(`${before}${inner}${after}`);
      next.push(`${before}${after}`);
    }

    results = next;
    if (!changed) break;
  }

  return results
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export function expandAnswerVariants(rawAnswers: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of rawAnswers) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Split top-level slash alternatives like "colour / color"
    const slashParts = trimmed.includes(" / ")
      ? trimmed.split(/\s+\/\s+/)
      : [trimmed];

    for (const slashPart of slashParts) {
      for (const inlineExpanded of expandInlineSlashTokens(slashPart)) {
        for (const parenExpanded of expandOptionalParens(inlineExpanded)) {
          if (parenExpanded && !seen.has(parenExpanded)) {
            seen.add(parenExpanded);
            out.push(parenExpanded);
          }
        }
      }
    }
  }

  return out;
}

function getDefaultTitle(skill: SkillType, part: number): string {
  if (skill === "reading") return `Passage ${part}`;
  if (skill === "writing") return `Task ${part}`;
  return `Part ${part}`;
}

function normalizeWarningCode(code: string): ExamImportWarningCode {
  return WARNING_CODE_SET.has(code)
    ? (code as ExamImportWarningCode)
    : "unsupported_block";
}

function sanitizeGroupConfig(
  rawConfig: Record<string, unknown> | undefined,
  groupType: QuestionGroupType,
  warnings: IExamImportWarning[],
  groupPath: string
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...(rawConfig ?? {}) };

  // Never keep non-ObjectId placeholders in media ID fields
  for (const idKey of ["imageMediaId", "introAudioMediaId", "sampleAnswerImageMediaId"] as const) {
    if (config[idKey] !== undefined && config[idKey] !== null) {
      if (typeof config[idKey] !== "string" || !OBJECT_ID_RE.test(config[idKey].trim())) {
        delete config[idKey];
      }
    }
  }

  if (typeof config.wordLimitText === "string" && config.wordLimitText.trim()) {
    if (typeof config.maxWords !== "number" || !Number.isInteger(config.maxWords) || config.maxWords < 1) {
      const inferred = inferMaxWordsFromText(config.wordLimitText);
      if (inferred !== undefined) {
        config.maxWords = inferred;
      }
    }
    if (config.allowNumbers === undefined && /\bnumber\b/i.test(config.wordLimitText)) {
      config.allowNumbers = true;
    }
  }

  if (typeof config.template === "string" && config.template.trim()) {
    const rawTpl = config.template.trim();
    if (groupType === "table_completion") {
      if (/<(?:table|p|ul|ol|div|br)\b/i.test(rawTpl)) {
        const converted = htmlToRichDoc(rawTpl);
        config.template = converted.plainText || rawTpl.replace(/<[^>]+>/g, " ").trim();
        if (converted.truncatedTable) {
          warnings.push({
            path: groupPath,
            code: "unsupported_block",
            message: "Bảng mẫu vượt quá 30 hàng hoặc 12 cột đã được rút gọn.",
          });
        }
      }
      delete config.templateDoc;
    } else if (/<(?:table|p|ul|ol|div|br)\b/i.test(rawTpl)) {
      const converted = htmlToRichDoc(rawTpl);
      config.templateDoc = converted.doc;
      config.template = converted.plainText || rawTpl.replace(/<[^>]+>/g, " ").trim();
      if (converted.truncatedTable) {
        warnings.push({
          path: groupPath,
          code: "unsupported_block",
          message: "Bảng mẫu vượt quá 30 hàng hoặc 12 cột đã được rút gọn.",
        });
      }
    } else if (!config.templateDoc) {
      config.templateDoc = plainTextToRichDoc(rawTpl);
    }
  }

  if (groupType === "writing_task_1" && config.writingTaskType !== undefined && config.writingTaskType !== null) {
    if (typeof config.writingTaskType !== "string" || !TASK1_TYPE_SET.has(config.writingTaskType)) {
      delete config.writingTaskType;
      warnings.push({
        path: groupPath,
        code: "low_confidence_type",
        message: "Không xác định chắc chắn dạng bài Writing Task 1 — vui lòng kiểm tra lại.",
      });
    }
  }

  if (groupType === "writing_task_2" && config.writingTaskType !== undefined && config.writingTaskType !== null) {
    if (typeof config.writingTaskType !== "string" || !TASK2_TYPE_SET.has(config.writingTaskType)) {
      delete config.writingTaskType;
      warnings.push({
        path: groupPath,
        code: "low_confidence_type",
        message: "Không xác định chắc chắn dạng bài Writing Task 2 — vui lòng kiểm tra lại.",
      });
    }
  }

  if (
    groupType === "true_false_not_given" &&
    (!Array.isArray(config.options) || config.options.length === 0)
  ) {
    config.options = [
      { id: "TRUE", text: "TRUE" },
      { id: "FALSE", text: "FALSE" },
      { id: "NOT GIVEN", text: "NOT GIVEN" },
    ];
  } else if (
    groupType === "yes_no_not_given" &&
    (!Array.isArray(config.options) || config.options.length === 0)
  ) {
    config.options = [
      { id: "YES", text: "YES" },
      { id: "NO", text: "NO" },
      { id: "NOT GIVEN", text: "NOT GIVEN" },
    ];
  }

  const parsed = QuestionGroupConfigObjectSchema.safeParse(config);
  if (parsed.success) {
    return parsed.data as Record<string, unknown>;
  }

  // Strip failing keys gracefully while preserving safe core fields
  const fallback: Record<string, unknown> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === "string") {
      delete config[key];
    }
  }
  const reparsed = QuestionGroupConfigObjectSchema.safeParse(config);
  return (reparsed.success ? reparsed.data : fallback) as Record<string, unknown>;
}

export function computeDraftWarnings(
  draft: CreateExamBody,
  baseWarnings: readonly IExamImportWarning[] = []
): IExamImportWarning[] {
  const warnings: IExamImportWarning[] = [...baseWarnings];
  const hasExamListeningAudio = Boolean(
    typeof draft.listeningAudioMediaId === "string" &&
      OBJECT_ID_RE.test(draft.listeningAudioMediaId)
  );

  (draft.sections ?? []).forEach((section, sIdx) => {
    const sectionPath = `sections.${sIdx}`;
    const hasSectionAudio =
      hasExamListeningAudio ||
      Boolean(section.mediaIds && section.mediaIds.some((id) => OBJECT_ID_RE.test(id)));

    if (section.skill === "listening" && !hasSectionAudio) {
      warnings.push({
        path: sectionPath,
        code: "needs_audio",
        message: `Phần Listening (${section.title || `Part ${section.part}`}) chưa có file audio.`,
      });
    }

    let sectionPoints = 0;

    (section.questionGroups ?? []).forEach((group, gIdx) => {
      const groupPath = `${sectionPath}.questionGroups.${gIdx}`;
      if (
        (group.groupType === "map_labelling" || group.groupType === "diagram_labelling") &&
        !(typeof group.config?.imageMediaId === "string" && OBJECT_ID_RE.test(group.config.imageMediaId))
      ) {
        warnings.push({
          path: groupPath,
          code: "needs_image",
          message: "Nhóm câu hỏi Map/Diagram cần gắn hình ảnh minh họa.",
        });
      }

      (group.questions ?? []).forEach((q, qIdx) => {
        const qPath = `${groupPath}.questions.${qIdx}`;
        const points = typeof q.points === "number" ? q.points : 1;
        if (!isOpenEndedSkill(section.skill)) {
          sectionPoints += points;
          const validAnswers = (q.acceptedAnswers ?? []).filter((a) => a.trim().length > 0);
          if (validAnswers.length === 0) {
            warnings.push({
              path: qPath,
              code: "missing_answer",
              message: `Câu ${q.questionNumber} chưa có đáp án đúng.`,
            });
          }
        }
      });
    });

    if (!isOpenEndedSkill(section.skill) && sectionPoints > 40) {
      warnings.push({
        path: sectionPath,
        code: "points_over_40",
        message: `Phần ${section.title || `Part ${section.part}`} có tổng ${sectionPoints} điểm, vượt quá 40 điểm IELTS.`,
      });
    }
  });

  // Deduplicate identical warnings
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.code}:${w.path}:${w.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function detectExplicitQuestionCountMismatch(
  rawText: string | undefined,
  aiStructure: ImportStructureOutput
): IExamImportWarning | null {
  let totalParsed = 0;
  let hadNonContiguous = false;
  const skillCounters: Record<string, number> = {};

  for (const sec of aiStructure.sections ?? []) {
    const skill = sec.skill ?? "reading";
    skillCounters[skill] = skillCounters[skill] ?? 0;
    for (const grp of sec.questionGroups ?? []) {
      for (const q of grp.questions ?? []) {
        totalParsed += 1;
        skillCounters[skill] += 1;
        if (
          typeof q.questionNumber === "number" &&
          q.questionNumber !== skillCounters[skill]
        ) {
          hadNonContiguous = true;
        }
      }
    }
  }

  if (rawText) {
    const rangeMatches = [...rawText.matchAll(/\bquestions?\s+(\d+)\s*[-–to]+\s*(\d+)\b/gi)];
    if (rangeMatches.length > 0) {
      let maxQuestionReferenced = 0;
      for (const m of rangeMatches) {
        const end = Number.parseInt(m[2], 10);
        if (Number.isFinite(end) && end <= 80 && end > maxQuestionReferenced) {
          maxQuestionReferenced = end;
        }
      }
      if (maxQuestionReferenced > 0 && totalParsed < maxQuestionReferenced && totalParsed > 0) {
        return {
          path: "sections",
          code: "count_mismatch",
          message: `Tài liệu đề cập tới câu ${maxQuestionReferenced} nhưng hệ thống bóc tách được ${totalParsed} câu — vui lòng rà soát lại.`,
        };
      }
    }
  }

  if (hadNonContiguous) {
    return {
      path: "sections",
      code: "count_mismatch",
      message: "Số thứ tự câu hỏi gốc không liên tục và đã được đánh số lại tự động.",
    };
  }

  return null;
}

export interface PostprocessImportInput {
  aiStructure: ImportStructureOutput;
  hints?: Partial<IExamImportHints>;
  extractedWarnings?: readonly IExamImportWarning[];
  rawText?: string;
}

export interface PostprocessImportResult {
  draft: CreateExamBody;
  warnings: IExamImportWarning[];
}

export function postprocessExamImportDraft(
  input: PostprocessImportInput
): PostprocessImportResult {
  const { aiStructure, hints, extractedWarnings = [], rawText } = input;
  const baseWarnings: IExamImportWarning[] = [...extractedWarnings];

  for (const w of aiStructure.warnings ?? []) {
    baseWarnings.push({
      path: w.path || "",
      code: normalizeWarningCode(w.code),
      message: w.message,
    });
  }

  const mismatchWarning = detectExplicitQuestionCountMismatch(rawText, aiStructure);
  if (mismatchWarning) {
    baseWarnings.push(mismatchWarning);
  }

  const rawTitle = (aiStructure.title?.trim() || hints?.title?.trim() || "Đề thi nhập từ tài liệu").trim();
  const title = rawTitle.length >= 3 ? rawTitle : "Đề thi nhập từ tài liệu";
  const kind = hints?.kind ?? aiStructure.kind ?? "practice";
  const rawDuration = aiStructure.durationMinutes ?? 60;
  const durationMinutes = Math.min(180, Math.max(10, Math.round(rawDuration)));

  const fallbackSkill: SkillType = hints?.skill ?? "reading";
  const rawSections = aiStructure.sections ?? [];

  const normalizedSectionsInput = rawSections.map((sec, sIdx) => {
    const skill: SkillType = sec.skill ?? fallbackSkill;
    const rawPart = sec.part ?? sIdx + 1;
    const part =
      skill === "speaking"
        ? Math.min(3, Math.max(1, rawPart))
        : Math.min(4, Math.max(1, rawPart));

    const sectionTitle = sec.title?.trim() || getDefaultTitle(skill, part);
    const sectionInstructions = sec.instructions?.trim() || undefined;
    const instructionsDoc = sectionInstructions
      ? plainTextToRichDoc(sectionInstructions)
      : undefined;

    let passageText = sec.passageText?.trim() || undefined;
    let passageDoc = passageText ? plainTextToRichDoc(passageText) : undefined;

    if (sec.passageHtml?.trim()) {
      const converted = htmlToRichDoc(sec.passageHtml);
      passageDoc = converted.doc;
      if (!passageText && converted.plainText) {
        passageText = converted.plainText;
      }
      if (converted.truncatedTable) {
        baseWarnings.push({
          path: `sections.${sIdx}`,
          code: "unsupported_block",
          message: "Bảng trong bài đọc vượt quá 30 hàng hoặc 12 cột đã được rút gọn.",
        });
      }
    }

    const questionGroups = (sec.questionGroups ?? []).map((grp, gIdx) => {
      const groupPath = `sections.${sIdx}.questionGroups.${gIdx}`;
      let groupType: QuestionGroupType = grp.groupType;

      if (skill === "speaking" && !groupType.startsWith("speaking_part_")) {
        groupType = `speaking_part_${Math.min(3, Math.max(1, part))}` as QuestionGroupType;
        baseWarnings.push({
          path: groupPath,
          code: "low_confidence_type",
          message: `Đã tự động điều chỉnh dạng câu hỏi sang ${groupType}.`,
        });
      } else if (skill !== "speaking" && groupType.startsWith("speaking_part_")) {
        groupType = "short_answer";
        baseWarnings.push({
          path: groupPath,
          code: "low_confidence_type",
          message: "Nhóm câu hỏi Speaking không hợp lệ trong kỹ năng này — đã chuyển về short_answer.",
        });
      }

      const groupInstructions = grp.instructions?.trim() ?? "";
      const groupInstructionsDoc = groupInstructions
        ? plainTextToRichDoc(groupInstructions)
        : undefined;

      const config = sanitizeGroupConfig(grp.config, groupType, baseWarnings, groupPath);

      const isWritingQuestion =
        skill === "writing" ||
        groupType === "writing_task_1" ||
        groupType === "writing_task_2";

      const questions = (grp.questions ?? []).map((q, qIdx) => {
        const prompt = q.prompt?.trim() ?? "";
        const promptDoc = isWritingQuestion && prompt ? plainTextToRichDoc(prompt) : undefined;
        const acceptedAnswers = isOpenEndedSkill(skill)
          ? []
          : expandAnswerVariants(q.acceptedAnswers ?? []);

        const rawExplanation = q.explanation?.trim();
        const builtExplanation = rawExplanation
          ? buildExplanationRichDoc(rawExplanation)
          : undefined;

        const rawPoints = typeof q.points === "number" ? Math.round(q.points) : 1;
        const points = Math.min(10, Math.max(1, rawPoints));

        return {
          questionNumber: q.questionNumber ?? qIdx + 1,
          prompt,
          ...(promptDoc ? { promptDoc } : {}),
          acceptedAnswers,
          points,
          ...(builtExplanation?.explanation
            ? {
                explanation: builtExplanation.explanation,
                explanationDoc: builtExplanation.explanationDoc,
              }
            : {}),
        };
      });

      return {
        groupType,
        instructions: groupInstructions,
        ...(groupInstructionsDoc ? { instructionsDoc: groupInstructionsDoc } : {}),
        config,
        questions,
      };
    });

    return {
      skill,
      part,
      title: sectionTitle,
      ...(sectionInstructions
        ? { instructions: sectionInstructions, instructionsDoc }
        : {}),
      ...(passageText ? { passageText } : {}),
      ...(passageDoc ? { passageDoc } : {}),
      ...(sec.transcript?.trim() ? { transcript: sec.transcript.trim() } : {}),
      questionGroups,
    };
  });

  const { sections: numberedSections } = normalizeExamSectionNumbering(
    normalizedSectionsInput
  );

  const candidateBody = {
    title,
    kind,
    durationMinutes,
    sections: numberedSections,
  };

  const validated = CreateExamSchema.shape.body.safeParse(candidateBody);
  if (!validated.success) {
    const details = validated.error.issues.slice(0, 8).map((i) => ({
      path: i.path.join("."),
      message: i.message,
    }));
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Dữ liệu đề thi AI trả về không hợp lệ với cấu trúc đề thi.",
      details
    );
  }

  const warnings = computeDraftWarnings(validated.data, baseWarnings);
  return {
    draft: validated.data,
    warnings,
  };
}
