import mongoose, { type Types } from "mongoose";
import { extractMediaId } from "../../common/utils/media.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { resolveSyncedPromptDoc } from "../../common/utils/rich-doc.util.js";
import { BadRequestError } from "../../common/errors/AppError.js";
import {
  normalizeBandConversion,
  validateBandConversion,
} from "../../common/utils/band-conversion.js";
import { collectRichDocMediaIds } from "../rich-text/rich-doc.validation.js";
import { resolveGroupImageMedia, toCandidateMediaItem } from "../attempts/attempt-candidate.builder.js";
import type { CandidateMediaItem } from "../attempts/attempt.types.js";
import type {
  ISpeakingSupport,
  QuestionGroupType,
  SkillType,
} from "../questions/question.model.js";
import { normalizeExamSectionNumbering } from "./exam-numbering.js";
import type {
  ExamKind,
  ExamPurpose,
  IBandConversion,
  IDictationSegment,
  IExam,
  IExamCurriculum,
  IExamPostSubmissionResources,
  IExamSection,
  IExamVocabularyItem,
  IImageMatchingItem,
  ILessonContent,
  ILessonPostVocabulary,
  ILessonPreVocabulary,
  IPracticeFlow,
  IQuestionGroup,
  IQuestionItem,
  ISummaryWritingTask,
  IWritingCollocation,
  IWritingDiscipline,
  IWritingSupport,
} from "./exam.model.js";
import type {
  BandConversionInput,
  CurriculumInput,
  ExamSectionInput,
  LessonContentInput,
  PostSubmissionResourcesInput,
  PracticeFlowInput,
  QuestionGroupInput,
  QuestionItemInput,
  SpeakingSupportInput,
  VocabularyItemInput,
  WritingDisciplineInput,
} from "./exam.validation.js";
import type {
  SerializedImageMatchingItem,
  SerializedLessonContent,
  SerializedPostSubmissionResources,
  SerializedQuestionGroup,
  SerializedQuestionItem,
  SerializedVocabularyItem,
} from "./exam.types.js";

export { normalizeBannerUrl, toStoredBannerUrl } from "../../config/minio.js";

export const SKILL_ORDER: SkillType[] = ["listening", "reading", "writing", "speaking"];

/** Distinct skills of an exam's sections, deduplicated and sorted IELTS-style. */
export function collectExamSkills(
  sections: Array<{ skill?: string | null }> | undefined | null
): SkillType[] {
  const present = new Set(
    (sections ?? [])
      .map((section) => section.skill)
      .filter((skill): skill is SkillType => SKILL_ORDER.includes(skill as SkillType))
  );
  return SKILL_ORDER.filter((skill) => present.has(skill));
}

const naturalTitleCollator = new Intl.Collator("vi", {
  numeric: true,
  sensitivity: "base",
});

/**
 * Natural title comparison so "CAM 8" sorts before "CAM 9" and "CAM 10"
 * instead of Mongo's lexicographic "CAM 10" < "CAM 8".
 */
export function compareExamTitles(a: string, b: string): number {
  return naturalTitleCollator.compare(a, b);
}

/**
 * Filter for a book group / curriculum collection.
 *
 * Known groups match their common aliases ("Cam 8", "Cambridge IELTS 18",
 * "Vol 2", "Road to IELTS"). Any other collection name matches literally on
 * either `curriculum.collectionName` or the exam title, so legacy exams that
 * only have the book name in their title still show up.
 */
export function buildCollectionFilter(
  collectionName: string
): Record<string, unknown> {
  const value = collectionName.trim();
  const normalized = value.toLowerCase();

  let matcher: RegExp;
  if (normalized === "cambridge") {
    matcher = /\bcam(?:bridge)?\b/i;
  } else if (normalized === "vol") {
    matcher = /\bvol(?:ume)?\b/i;
  } else if (normalized === "road to ielts") {
    matcher = /road\s*to\s*ielts/i;
  } else {
    matcher = new RegExp(escapeRegExp(value), "i");
  }

  return {
    $or: [{ "curriculum.collectionName": matcher }, { title: matcher }],
  };
}

/**
 * Legacy exams were created before `kind` existed. In Mongo, `null` inside
 * `$in` also matches missing fields, so mock filters must include both
 * `"mock"` and `null` during/after migration.
 */
export function examKindFilter(
  kind: ExamKind
): ExamKind | { $in: Array<ExamKind | null> } {
  return kind === "mock" ? { $in: ["mock", null] } : "practice";
}

export function examPurposeFilter(
  purpose: ExamPurpose
): ExamPurpose | { $in: Array<ExamPurpose | null> } {
  return purpose === "placement" ? "placement" : { $in: ["standard", null] };
}

export function getDefaultSectionTitle(skill: SkillType, part: number): string {
  if (skill === "reading") return `Passage ${part}`;
  if (skill === "writing") return `Task ${part}`;
  return `Part ${part}`;
}

export function toSafeObjectId(id: unknown): Types.ObjectId | undefined {
  if (!id) return undefined;
  const str = String(id).trim();
  if (mongoose.Types.ObjectId.isValid(str) && /^[0-9a-fA-F]{24}$/.test(str)) {
    return new mongoose.Types.ObjectId(str);
  }
  return undefined;
}

export function mapSpeakingSupportInput(
  input?: SpeakingSupportInput | null
): ISpeakingSupport | undefined {
  if (!input) return undefined;

  const sampleAnswerAudioMediaId = toSafeObjectId(input.sampleAnswerAudioMediaId);
  const builderInput = input.builder;
  const builder = builderInput
    ? {
        ...(typeof builderInput.directAnswer === "string"
          ? { directAnswer: builderInput.directAnswer }
          : {}),
        ...(typeof builderInput.reason === "string" ? { reason: builderInput.reason } : {}),
        ...(typeof builderInput.example === "string" ? { example: builderInput.example } : {}),
        ...(typeof builderInput.conclusion === "string"
          ? { conclusion: builderInput.conclusion }
          : {}),
      }
    : undefined;

  const mapped: ISpeakingSupport = {
    ...(typeof input.sampleAnswerText === "string"
      ? { sampleAnswerText: input.sampleAnswerText }
      : {}),
    ...(input.sampleAnswerDoc ? { sampleAnswerDoc: input.sampleAnswerDoc } : {}),
    ...(sampleAnswerAudioMediaId ? { sampleAnswerAudioMediaId } : {}),
    ...(Array.isArray(input.sampleSentenceTimings)
      ? {
          sampleSentenceTimings: input.sampleSentenceTimings.map((t) => ({
            start: t.start,
            end: t.end,
          })),
        }
      : {}),
    ...(builder && Object.keys(builder).length > 0 ? { builder } : {}),
    ...(Array.isArray(input.suggestedVocabulary)
      ? { suggestedVocabulary: [...input.suggestedVocabulary] }
      : {}),
  };

  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

export function mapQuestionItemInput(
  item: QuestionItemInput,
  groupType?: string
): Partial<IQuestionItem> {
  const safeId = toSafeObjectId(item._id);
  const mediaIds = (item.mediaIds ?? [])
    .map(toSafeObjectId)
    .filter((id): id is Types.ObjectId => id !== undefined);
  const speakingSupport = mapSpeakingSupportInput(item.speakingSupport);

  return {
    ...(safeId ? { _id: safeId } : {}),
    questionNumber: item.questionNumber,
    prompt: item.prompt ?? "",
    promptDoc: resolveSyncedPromptDoc(item.prompt, item.promptDoc, groupType),
    acceptedAnswers: item.acceptedAnswers ?? [],
    points: item.points ?? 1,
    explanation: item.explanation ?? undefined,
    explanationDoc: item.explanationDoc ?? undefined,
    mediaIds,
    ...(speakingSupport ? { speakingSupport } : {}),
  };
}

export function mapQuestionGroupInput(group: QuestionGroupInput): Partial<IQuestionGroup> {
  const safeId = toSafeObjectId(group._id);
  return {
    ...(safeId ? { _id: safeId } : {}),
    groupType: group.groupType as QuestionGroupType,
    instructions: group.instructions ?? "",
    instructionsDoc: group.instructionsDoc ?? undefined,
    config: group.config ?? {},
    questions: (group.questions ?? []).map((item) =>
      mapQuestionItemInput(item, group.groupType)
    ) as IQuestionItem[],
  };
}

export function mapSections(
  sections: ExamSectionInput[],
  previousSections?: IExamSection[]
): IExamSection[] {
  const prevById = new Map<string, IExamSection>();
  for (const prev of previousSections ?? []) {
    if (prev._id) {
      prevById.set(prev._id.toString(), prev);
    }
  }

  const mapped = sections.map((section) => {
    const safeId = toSafeObjectId(section._id);
    const prevSection = safeId ? prevById.get(safeId.toString()) : undefined;
    const nextAudioIntroEndSeconds =
      section.audioIntroEndSeconds === undefined
        ? prevSection?.audioIntroEndSeconds
        : section.audioIntroEndSeconds === null
          ? undefined
          : section.audioIntroEndSeconds;

    const mediaIds = (section.mediaIds ?? [])
      .map(toSafeObjectId)
      .filter((mediaId): mediaId is Types.ObjectId => mediaId !== undefined);

    let questionGroups = (section.questionGroups ?? []).map(
      mapQuestionGroupInput
    ) as IQuestionGroup[];

    // Simplified Writing authoring: if a Writing section is saved without manual
    // questionGroups, synthesize the backing writing_task_1 / writing_task_2
    // group automatically so exams & attempts stay structurally uniform.
    if (section.skill === "writing" && questionGroups.length === 0) {
      const isTask2 = section.part === 2;
      questionGroups = [
        {
          groupType: isTask2 ? "writing_task_2" : "writing_task_1",
          instructions: section.instructions ?? "",
          ...(section.instructionsDoc ? { instructionsDoc: section.instructionsDoc } : {}),
          config: { minWords: isTask2 ? 250 : 150 },
          questions: [
            {
              questionNumber: 1,
              prompt: section.passageText ?? "",
              ...(section.passageDoc ? { promptDoc: section.passageDoc } : {}),
              acceptedAnswers: [],
              points: 1,
              mediaIds,
            } as unknown as IQuestionItem,
          ],
        } as unknown as IQuestionGroup,
      ];
    }

    return {
      ...(safeId ? { _id: safeId } : {}),
      skill: section.skill,
      part: section.part,
      title: section.title?.trim() || getDefaultSectionTitle(section.skill, section.part),
      instructions: section.instructions ?? undefined,
      instructionsDoc: section.instructionsDoc ?? undefined,
      passageText: section.passageText ?? undefined,
      passageDoc: section.passageDoc ?? undefined,
      transcript: section.transcript ?? undefined,
      ...(typeof nextAudioIntroEndSeconds === "number"
        ? { audioIntroEndSeconds: nextAudioIntroEndSeconds }
        : {}),
      mediaIds,
      questionGroups,
    } as IExamSection;
  });

  return normalizeExamSectionNumbering(mapped).sections;
}

/**
 * Deterministic JSON with sorted object keys.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Stable signature of the *candidate-visible* exam content.
 */
export function examContentSignature(sections: IExamSection[] | undefined): string {
  const normalized = normalizeExamSectionNumbering(sections ?? []).sections;
  return stableStringify(
    normalized.map((section) => ({
      id: section._id?.toString() ?? null,
      skill: section.skill,
      part: section.part,
      title: section.title ?? "",
      instructions: section.instructions ?? "",
      instructionsDoc: section.instructionsDoc ?? null,
      passageText: section.passageText ?? "",
      passageDoc: section.passageDoc ?? null,
      transcript: section.transcript ?? "",
      mediaIds: (section.mediaIds ?? []).map(extractMediaId).sort(),
      questionGroups: (section.questionGroups ?? []).map((group) => ({
        id: group._id?.toString() ?? null,
        groupType: group.groupType,
        instructions: group.instructions ?? "",
        instructionsDoc: group.instructionsDoc ?? null,
        config: group.config ?? {},
        questions: (group.questions ?? []).map((question) => ({
          id: question._id?.toString() ?? null,
          questionNumber: question.questionNumber,
          prompt: question.prompt ?? "",
          promptDoc: question.promptDoc ?? null,
          acceptedAnswers: question.acceptedAnswers ?? [],
          points: question.points ?? 1,
          explanation: question.explanation ?? null,
          explanationDoc: question.explanationDoc ?? null,
          mediaIds: (question.mediaIds ?? []).map(extractMediaId).sort(),
        })),
      })),
    }))
  );
}

export interface SerializedSpeakingSupport {
  sampleAnswerText?: string;
  sampleAnswerDoc?: Record<string, unknown>;
  sampleAnswerAudioMediaId?: string;
  sampleAnswerAudioUrl?: string;
  sampleSentenceTimings?: Array<{ start: number; end: number }>;
  builder?: {
    directAnswer?: string;
    reason?: string;
    example?: string;
    conclusion?: string;
  };
  suggestedVocabulary?: string[];
}

export function serializeSpeakingSupport(
  support: ISpeakingSupport | null | undefined,
  mediaUrlMap?: Map<string, string>
): SerializedSpeakingSupport | undefined {
  if (!support) return undefined;
  const plain = toPlainObject(support);
  const audioId = extractMediaId(plain.sampleAnswerAudioMediaId);
  const audioUrl = audioId ? mediaUrlMap?.get(audioId) : undefined;
  const builderPlain = plain.builder ? toPlainObject(plain.builder) : undefined;
  const builder = builderPlain
    ? {
        ...(builderPlain.directAnswer !== undefined
          ? { directAnswer: builderPlain.directAnswer }
          : {}),
        ...(builderPlain.reason !== undefined ? { reason: builderPlain.reason } : {}),
        ...(builderPlain.example !== undefined ? { example: builderPlain.example } : {}),
        ...(builderPlain.conclusion !== undefined ? { conclusion: builderPlain.conclusion } : {}),
      }
    : undefined;

  const serialized: SerializedSpeakingSupport = {
    ...(plain.sampleAnswerText !== undefined ? { sampleAnswerText: plain.sampleAnswerText } : {}),
    ...(plain.sampleAnswerDoc ? { sampleAnswerDoc: plain.sampleAnswerDoc } : {}),
    ...(audioId && /^[0-9a-fA-F]{24}$/.test(audioId)
      ? { sampleAnswerAudioMediaId: audioId }
      : {}),
    ...(audioUrl ? { sampleAnswerAudioUrl: audioUrl } : {}),
    ...(Array.isArray(plain.sampleSentenceTimings)
      ? {
          sampleSentenceTimings: plain.sampleSentenceTimings.map((t) => {
            const tp = toPlainObject(t);
            return { start: tp.start, end: tp.end };
          }),
        }
      : {}),
    ...(builder && Object.keys(builder).length > 0 ? { builder } : {}),
    ...(Array.isArray(plain.suggestedVocabulary)
      ? { suggestedVocabulary: [...plain.suggestedVocabulary] }
      : {}),
  };

  return Object.keys(serialized).length > 0 ? serialized : undefined;
}

export function serializeQuestionItem(
  item: IQuestionItem,
  mediaUrlMap?: Map<string, string>
): SerializedQuestionItem & { speakingSupport?: SerializedSpeakingSupport } {
  const mediaIds = (item.mediaIds ?? []).map(extractMediaId).filter(Boolean);
  const media = (item.mediaIds ?? [])
    .map((m) => toCandidateMediaItem(m, mediaUrlMap))
    .filter((m): m is CandidateMediaItem => m !== null);
  const speakingSupport = serializeSpeakingSupport(item.speakingSupport, mediaUrlMap);

  return {
    id: item._id?.toString() ?? "",
    questionNumber: item.questionNumber,
    prompt: item.prompt ?? "",
    ...(item.promptDoc ? { promptDoc: item.promptDoc } : {}),
    acceptedAnswers: item.acceptedAnswers ?? [],
    points: item.points ?? 1,
    explanation: item.explanation ?? null,
    ...(item.explanationDoc ? { explanationDoc: item.explanationDoc } : {}),
    mediaIds,
    media,
    ...(speakingSupport ? { speakingSupport } : {}),
  };
}

export function serializeQuestionGroup(
  group: IQuestionGroup,
  mediaUrlMap?: Map<string, string>
): SerializedQuestionGroup {
  const media = resolveGroupImageMedia(group, mediaUrlMap);
  const config: Record<string, unknown> = group.config ? { ...group.config } : {};
  const sampleAnswerImageId = extractMediaId(config.sampleAnswerImageMediaId);
  const sampleAnswerImageUrl = sampleAnswerImageId
    ? mediaUrlMap?.get(sampleAnswerImageId)
    : undefined;
  if (sampleAnswerImageUrl) {
    config.sampleAnswerImageUrl = sampleAnswerImageUrl;
  }
  const introAudioId = extractMediaId(config.introAudioMediaId);
  const introAudioUrl = introAudioId ? mediaUrlMap?.get(introAudioId) : undefined;
  if (introAudioUrl) {
    config.introAudioUrl = introAudioUrl;
  }

  return {
    id: group._id?.toString() ?? "",
    groupType: group.groupType,
    instructions: group.instructions ?? "",
    ...(group.instructionsDoc ? { instructionsDoc: group.instructionsDoc } : {}),
    config,
    media,
    questions: (group.questions ?? []).map((item) =>
      serializeQuestionItem(item, mediaUrlMap)
    ),
  };
}

export function normalizeTopicTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function normalizeTopicTags(tags?: readonly string[] | null): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of tags) {
    const clean = normalizeTopicTag(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
    if (normalized.length >= 10) break;
  }
  return normalized;
}

export function mapCurriculumInput(curriculum?: CurriculumInput | null): IExamCurriculum | undefined {
  if (!curriculum) return undefined;
  return {
    collectionName: curriculum.collectionName ?? undefined,
    testNumber: curriculum.testNumber ?? undefined,
    part: curriculum.part ?? curriculum.partOrPassage ?? undefined,
    orderIndex: curriculum.orderIndex ?? undefined,
  };
}

export function mapWritingDisciplineInput(
  input?: WritingDisciplineInput | null
): IWritingDiscipline | undefined {
  if (!input) return undefined;
  const mapped: IWritingDiscipline = {
    ...(input.blockClipboard !== undefined ? { blockClipboard: input.blockClipboard } : {}),
    ...(input.timeLimitMinutes !== undefined ? { timeLimitMinutes: input.timeLimitMinutes } : {}),
  };
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

export function mapVocabularyItemInput(v: VocabularyItemInput): IExamVocabularyItem {
  const safeId = toSafeObjectId(v._id);
  const audioMediaId = toSafeObjectId(v.audioMediaId);
  const imageMediaId = toSafeObjectId(v.imageMediaId);

  return {
    ...(safeId ? { _id: safeId } : {}),
    word: v.word,
    phonetic: v.phonetic ?? undefined,
    ...(v.partOfSpeech ? { partOfSpeech: v.partOfSpeech } : {}),
    meaning: v.meaning,
    ...(v.meaningEn !== undefined && v.meaningEn !== null ? { meaningEn: v.meaningEn } : {}),
    contextSentence: v.contextSentence ?? undefined,
    ...(v.examples && v.examples.length > 0 ? { examples: v.examples } : {}),
    ...(v.synonyms && v.synonyms.length > 0 ? { synonyms: v.synonyms } : {}),
    ...(v.antonyms && v.antonyms.length > 0 ? { antonyms: v.antonyms } : {}),
    ...(audioMediaId ? { audioMediaId } : {}),
    ...(imageMediaId ? { imageMediaId } : {}),
  };
}

export function mapResourcesInput(resources?: PostSubmissionResourcesInput | null): IExamPostSubmissionResources | undefined {
  if (!resources) return undefined;
  const solutionDocumentMediaId = toSafeObjectId(resources.solutionDocumentMediaId);
  return {
    solutionVideoUrl: resources.solutionVideoUrl ?? undefined,
    solutionDocumentUrl: resources.solutionDocumentUrl ?? undefined,
    ...(solutionDocumentMediaId ? { solutionDocumentMediaId } : {}),
    solutionNotes: resources.solutionNotes ?? undefined,
    ...(resources.solutionNotesDoc ? { solutionNotesDoc: resources.solutionNotesDoc } : {}),
    vocabularyItems: (resources.vocabularyItems ?? []).map(mapVocabularyItemInput),
  };
}

function collectGroupRichDocMediaIds(
  group: IQuestionGroup,
  includePostSubmit: boolean,
  ids: Set<string>
): void {
  for (const id of collectRichDocMediaIds(group.instructionsDoc)) ids.add(id);
  for (const id of collectRichDocMediaIds(group.config?.templateDoc)) ids.add(id);
  if (includePostSubmit) {
    for (const id of collectRichDocMediaIds(group.config?.sampleAnswerDoc)) ids.add(id);
  }
  for (const q of group.questions ?? []) {
    for (const id of collectRichDocMediaIds(q.promptDoc)) ids.add(id);
    if (includePostSubmit) {
      for (const id of collectRichDocMediaIds(q.explanationDoc)) ids.add(id);
      for (const id of collectRichDocMediaIds(q.speakingSupport?.sampleAnswerDoc)) {
        ids.add(id);
      }
    }
  }
}

export function collectExamRichDocMediaIds(
  exam: Partial<Pick<IExam, "sections" | "postSubmissionResources" | "lessonContent">> | null | undefined,
  options?: { includePostSubmitContent?: boolean }
): string[] {
  if (!exam) return [];
  const includePostSubmit = options?.includePostSubmitContent === true;
  const ids = new Set<string>();

  for (const section of exam.sections ?? []) {
    for (const id of collectRichDocMediaIds(section.instructionsDoc)) ids.add(id);
    for (const id of collectRichDocMediaIds(section.passageDoc)) ids.add(id);
    for (const group of section.questionGroups ?? []) {
      collectGroupRichDocMediaIds(group, includePostSubmit, ids);
    }
  }

  if (includePostSubmit && exam.postSubmissionResources?.solutionNotesDoc) {
    for (const id of collectRichDocMediaIds(exam.postSubmissionResources.solutionNotesDoc)) {
      ids.add(id);
    }
  }

  if (includePostSubmit && exam.lessonContent) {
    const lc = exam.lessonContent;
    if (lc.preVocabulary) {
      for (const id of collectRichDocMediaIds(lc.preVocabulary.introDoc)) ids.add(id);
      for (const group of lc.preVocabulary.warmupGroups ?? []) {
        collectGroupRichDocMediaIds(group, true, ids);
      }
    }
    if (lc.postVocabulary) {
      if (lc.postVocabulary.miniReading?.passageDoc) {
        for (const id of collectRichDocMediaIds(lc.postVocabulary.miniReading.passageDoc)) {
          ids.add(id);
        }
      }
      for (const group of lc.postVocabulary.miniReading?.questionGroups ?? []) {
        collectGroupRichDocMediaIds(group, true, ids);
      }
      for (const group of lc.postVocabulary.exerciseGroups ?? []) {
        collectGroupRichDocMediaIds(group, true, ids);
      }
      if (lc.postVocabulary.summaryWriting?.promptDoc) {
        for (const id of collectRichDocMediaIds(lc.postVocabulary.summaryWriting.promptDoc)) {
          ids.add(id);
        }
      }
    }
  }

  return [...ids];
}

export function collectExamReferencedMediaIds(
  exam: Partial<
    Pick<
      IExam,
      "listeningAudioMediaId" | "sections" | "postSubmissionResources" | "lessonContent"
    >
  > | null | undefined
): string[] {
  if (!exam) return [];
  const ids = new Set<string>();

  const addIfValid = (raw: unknown) => {
    const id = extractMediaId(raw);
    if (id && /^[0-9a-fA-F]{24}$/.test(id)) ids.add(id);
  };

  const collectGroupMedia = (group: IQuestionGroup) => {
    addIfValid(group.config?.imageMediaId);
    addIfValid(group.config?.sampleAnswerImageMediaId);
    addIfValid(group.config?.introAudioMediaId);
    for (const q of group.questions ?? []) {
      for (const m of q.mediaIds ?? []) addIfValid(m);
      addIfValid(q.speakingSupport?.sampleAnswerAudioMediaId);
    }
  };

  addIfValid(exam.listeningAudioMediaId);

  for (const section of exam.sections ?? []) {
    for (const m of section.mediaIds ?? []) addIfValid(m);
    for (const group of section.questionGroups ?? []) {
      collectGroupMedia(group);
    }
  }

  for (const id of collectExamRichDocMediaIds(exam, { includePostSubmitContent: true })) {
    ids.add(id);
  }

  const resources = exam.postSubmissionResources;
  if (resources) {
    addIfValid(resources.solutionDocumentMediaId);
    for (const item of resources.vocabularyItems ?? []) {
      addIfValid(item.audioMediaId);
      addIfValid(item.imageMediaId);
    }
  }

  const lc = exam.lessonContent;
  if (lc) {
    if (lc.preVocabulary) {
      addIfValid(lc.preVocabulary.introImageMediaId);
      for (const card of lc.preVocabulary.cards ?? []) {
        addIfValid(card.audioMediaId);
        addIfValid(card.imageMediaId);
      }
      for (const group of lc.preVocabulary.warmupGroups ?? []) {
        collectGroupMedia(group);
      }
    }
    if (lc.postVocabulary) {
      for (const item of lc.postVocabulary.imageMatching?.items ?? []) {
        addIfValid(item.imageMediaId);
      }
      for (const group of lc.postVocabulary.miniReading?.questionGroups ?? []) {
        collectGroupMedia(group);
      }
      for (const group of lc.postVocabulary.exerciseGroups ?? []) {
        collectGroupMedia(group);
      }
    }
  }

  return [...ids];
}

export function serializePostSubmissionResources(
  resources: IExamPostSubmissionResources | null | undefined,
  mediaUrlMap?: Map<string, string>
): SerializedPostSubmissionResources | undefined {
  if (!resources) return undefined;

  const plain =
    typeof (resources as { toObject?: () => IExamPostSubmissionResources }).toObject ===
    "function"
      ? (resources as unknown as { toObject: () => IExamPostSubmissionResources }).toObject()
      : resources;

  const docMediaId = extractMediaId(plain.solutionDocumentMediaId);
  const presignedDocUrl = docMediaId ? mediaUrlMap?.get(docMediaId) : undefined;
  const solutionDocumentMeta =
    docMediaId && mediaUrlMap
      ? toCandidateMediaItem(plain.solutionDocumentMediaId, mediaUrlMap)
      : null;

  const serializedVocab: SerializedVocabularyItem[] | undefined = plain.vocabularyItems
    ? plain.vocabularyItems.map((item) => {
        const audioId = extractMediaId(item.audioMediaId);
        const imageId = extractMediaId(item.imageMediaId);
        const audioUrl = audioId ? mediaUrlMap?.get(audioId) : undefined;
        const imageUrl = imageId ? mediaUrlMap?.get(imageId) : undefined;
        return {
          ...item,
          ...(audioUrl ? { audioUrl } : {}),
          ...(imageUrl ? { imageUrl } : {}),
        };
      })
    : undefined;

  return {
    ...plain,
    ...(!plain.solutionDocumentUrl?.trim() && presignedDocUrl ? { solutionDocumentUrl: presignedDocUrl } : {}),
    ...(solutionDocumentMeta ? { solutionDocumentMeta } : {}),
    ...(serializedVocab !== undefined ? { vocabularyItems: serializedVocab } : {}),
  };
}

export function mapPracticeFlowInput(
  input: PracticeFlowInput | null | undefined,
  existing?: IPracticeFlow
): IPracticeFlow | undefined {
  if (input === null) return undefined;
  if (input === undefined) return existing;

  const swapStep3And4 =
    input.swapStep3And4 !== undefined
      ? input.swapStep3And4
      : existing?.swapStep3And4 ?? false;

  const listeningIntroEndSeconds =
    input.listeningIntroEndSeconds === undefined
      ? existing?.listeningIntroEndSeconds
      : input.listeningIntroEndSeconds === null
        ? undefined
        : input.listeningIntroEndSeconds;

  return {
    swapStep3And4,
    ...(typeof listeningIntroEndSeconds === "number"
      ? { listeningIntroEndSeconds }
      : {}),
  };
}

export function mapLessonContentInput(
  input: LessonContentInput | null | undefined,
  existing?: ILessonContent,
  options?: { listeningSectionIds?: Set<string> }
): ILessonContent | undefined {
  if (input === null) return undefined;
  if (input === undefined) return existing;

  let nextPreVocab: ILessonPreVocabulary | undefined = existing?.preVocabulary;
  if (input.preVocabulary === null) {
    nextPreVocab = undefined;
  } else if (input.preVocabulary !== undefined) {
    const pre = input.preVocabulary;
    const introImageMediaId = toSafeObjectId(pre.introImageMediaId);
    nextPreVocab = {
      ...(pre.introDoc ? { introDoc: pre.introDoc } : {}),
      ...(pre.introText !== undefined && pre.introText !== null
        ? { introText: pre.introText }
        : {}),
      ...(introImageMediaId ? { introImageMediaId } : {}),
      cards: (pre.cards ?? []).map(mapVocabularyItemInput),
      ...(pre.warmupGroups
        ? {
            warmupGroups: pre.warmupGroups.map(
              mapQuestionGroupInput
            ) as IQuestionGroup[],
          }
        : {}),
    };
  }

  let nextDictation: ILessonContent["dictation"] | undefined = existing?.dictation;
  if (input.dictation === null) {
    nextDictation = undefined;
  } else if (input.dictation !== undefined) {
    const segments: IDictationSegment[] = (input.dictation.segments ?? []).map((seg) => {
      const sectionId = toSafeObjectId(seg.sectionId);
      if (
        !sectionId ||
        (options?.listeningSectionIds &&
          !options.listeningSectionIds.has(sectionId.toString()))
      ) {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          "Đoạn dictation phải gắn với một phần thi Listening hợp lệ."
        );
      }
      const safeId = toSafeObjectId(seg._id);
      return {
        ...(safeId ? { _id: safeId } : {}),
        sectionId,
        order: seg.order,
        ...(seg.speaker ? { speaker: seg.speaker } : {}),
        startSec: seg.startSec,
        endSec: seg.endSec,
        clozeText: seg.clozeText,
        blanks: seg.blanks.map((b) => ({
          key: b.key,
          acceptedAnswers: [...b.acceptedAnswers],
        })),
      };
    });
    nextDictation = { segments };
  }

  let nextPostVocab: ILessonPostVocabulary | undefined = existing?.postVocabulary;
  if (input.postVocabulary === null) {
    nextPostVocab = undefined;
  } else if (input.postVocabulary !== undefined) {
    const post = input.postVocabulary;
    nextPostVocab = {
      ...(post.imageMatching
        ? {
            imageMatching: {
              showWordBank: post.imageMatching.showWordBank,
              items: post.imageMatching.items
                .map((item): IImageMatchingItem | null => {
                  const imageMediaId = toSafeObjectId(item.imageMediaId);
                  if (!imageMediaId) return null;
                  const safeId = toSafeObjectId(item._id);
                  const cardId = toSafeObjectId(item.cardId);
                  return {
                    ...(safeId ? { _id: safeId } : {}),
                    ...(cardId ? { cardId } : {}),
                    imageMediaId,
                    acceptedAnswers: [...item.acceptedAnswers],
                  };
                })
                .filter((item): item is IImageMatchingItem => item !== null),
            },
          }
        : {}),
      ...(post.miniReading
        ? {
            miniReading: {
              ...(post.miniReading.passageDoc
                ? { passageDoc: post.miniReading.passageDoc }
                : {}),
              ...(post.miniReading.passageText !== undefined &&
              post.miniReading.passageText !== null
                ? { passageText: post.miniReading.passageText }
                : {}),
              questionGroups: post.miniReading.questionGroups.map(
                mapQuestionGroupInput
              ) as IQuestionGroup[],
            },
          }
        : {}),
      ...(post.exerciseGroups
        ? {
            exerciseGroups: post.exerciseGroups.map(
              mapQuestionGroupInput
            ) as IQuestionGroup[],
          }
        : {}),
      ...(post.summaryWriting
        ? {
            summaryWriting: {
              ...(post.summaryWriting.promptDoc
                ? { promptDoc: post.summaryWriting.promptDoc }
                : {}),
              promptText: post.summaryWriting.promptText ?? "",
              minWords: post.summaryWriting.minWords,
              maxWords: post.summaryWriting.maxWords,
              outlineHints: [...post.summaryWriting.outlineHints],
              targetCardIds: post.summaryWriting.targetCardIds
                .map(toSafeObjectId)
                .filter((id): id is Types.ObjectId => id !== undefined),
            } satisfies ISummaryWritingTask,
          }
        : {}),
    };
  }

  // Always auto-filter stale targetCardIds against current preVocabulary.cards
  if (nextPostVocab?.summaryWriting) {
    const validCardIds = new Set(
      (nextPreVocab?.cards ?? [])
        .map((c) => c._id?.toString())
        .filter((id): id is string => Boolean(id))
    );
    nextPostVocab = {
      ...nextPostVocab,
      summaryWriting: {
        ...nextPostVocab.summaryWriting,
        targetCardIds: (nextPostVocab.summaryWriting.targetCardIds ?? []).filter(
          (id) => validCardIds.has(id.toString())
        ),
      },
    };
  }

  let nextWritingSupport: IWritingSupport | undefined = existing?.writingSupport;
  if (input.writingSupport === null) {
    nextWritingSupport = undefined;
  } else if (input.writingSupport !== undefined) {
    const ws = input.writingSupport;
    const collocations: IWritingCollocation[] = (ws.collocations ?? []).map((c) => {
      const safeId = toSafeObjectId(c._id);
      return {
        ...(safeId ? { _id: safeId } : {}),
        phrase: c.phrase,
        ...(c.meaningVi !== undefined && c.meaningVi !== null ? { meaningVi: c.meaningVi } : {}),
        ...(c.example !== undefined && c.example !== null ? { example: c.example } : {}),
        ...(c.topic !== undefined && c.topic !== null ? { topic: c.topic } : {}),
      };
    });
    const hasOutlineTips =
      ws.outlineTips !== undefined &&
      ws.outlineTips !== null &&
      ((ws.outlineTips.task1?.length ?? 0) > 0 || (ws.outlineTips.task2?.length ?? 0) > 0);
    nextWritingSupport = {
      collocations,
      ...(hasOutlineTips && ws.outlineTips
        ? {
            outlineTips: {
              ...(ws.outlineTips.task1 !== undefined ? { task1: [...ws.outlineTips.task1] } : {}),
              ...(ws.outlineTips.task2 !== undefined ? { task2: [...ws.outlineTips.task2] } : {}),
            },
          }
        : {}),
    };
  }

  if (!nextPreVocab && !nextDictation && !nextPostVocab && !nextWritingSupport) {
    return undefined;
  }

  return {
    ...(nextPreVocab ? { preVocabulary: nextPreVocab } : {}),
    ...(nextDictation ? { dictation: nextDictation } : {}),
    ...(nextPostVocab ? { postVocabulary: nextPostVocab } : {}),
    ...(nextWritingSupport ? { writingSupport: nextWritingSupport } : {}),
  };
}

function toPlainObject<T>(value: T): T {
  if (
    value &&
    typeof value === "object" &&
    "toObject" in value &&
    typeof (value as { toObject?: () => T }).toObject === "function"
  ) {
    return (value as unknown as { toObject: () => T }).toObject();
  }
  return value;
}

export function serializeLessonContent(
  lessonContent: ILessonContent | null | undefined,
  mediaUrlMap?: Map<string, string>
): SerializedLessonContent | undefined {
  if (!lessonContent) return undefined;
  const plain = toPlainObject(lessonContent);

  const result: SerializedLessonContent = {};

  if (plain.preVocabulary) {
    const pre = toPlainObject(plain.preVocabulary);
    const introImgId = extractMediaId(pre.introImageMediaId);
    const introImageUrl = introImgId ? mediaUrlMap?.get(introImgId) : undefined;
    result.preVocabulary = {
      ...(pre.introDoc ? { introDoc: pre.introDoc } : {}),
      ...(pre.introText !== undefined ? { introText: pre.introText } : {}),
      ...(pre.introImageMediaId ? { introImageMediaId: pre.introImageMediaId } : {}),
      ...(introImageUrl ? { introImageUrl } : {}),
      cards: (pre.cards ?? []).map((card): SerializedVocabularyItem => {
        const c = toPlainObject(card);
        const audioId = extractMediaId(c.audioMediaId);
        const imageId = extractMediaId(c.imageMediaId);
        const audioUrl = audioId ? mediaUrlMap?.get(audioId) : undefined;
        const imageUrl = imageId ? mediaUrlMap?.get(imageId) : undefined;
        return {
          ...c,
          ...(audioUrl ? { audioUrl } : {}),
          ...(imageUrl ? { imageUrl } : {}),
        };
      }),
      ...(pre.warmupGroups ? { warmupGroups: pre.warmupGroups.map((group) => serializeQuestionGroup(group, mediaUrlMap)) } : {}),
    };
  }

  if (plain.dictation) {
    result.dictation = toPlainObject(plain.dictation);
  }

  if (plain.postVocabulary) {
    const post = toPlainObject(plain.postVocabulary);
    result.postVocabulary = {
      ...(post.imageMatching
        ? {
            imageMatching: {
              showWordBank: post.imageMatching.showWordBank,
              items: (post.imageMatching.items ?? []).map(
                (item): SerializedImageMatchingItem => {
                  const it = toPlainObject(item);
                  const imgId = extractMediaId(it.imageMediaId);
                  const imageUrl = imgId ? mediaUrlMap?.get(imgId) : undefined;
                  return {
                    ...it,
                    ...(imageUrl ? { imageUrl } : {}),
                  };
                }
              ),
            },
          }
        : {}),
      ...(post.miniReading ? { miniReading: {
        ...toPlainObject(post.miniReading),
        questionGroups: post.miniReading.questionGroups.map((group) => serializeQuestionGroup(group, mediaUrlMap)),
      } } : {}),
      ...(post.exerciseGroups ? { exerciseGroups: post.exerciseGroups.map((group) => serializeQuestionGroup(group, mediaUrlMap)) } : {}),
      ...(post.summaryWriting ? { summaryWriting: post.summaryWriting } : {}),
    };
  }

  if (plain.writingSupport) {
    result.writingSupport = toPlainObject(plain.writingSupport);
  }

  return result;
}

export function mapBandConversionInput(
  input?: BandConversionInput | null
): IBandConversion | undefined {
  if (!input) return undefined;
  const config = normalizeBandConversion(input);
  const issues = validateBandConversion(config);
  if (issues.length > 0) {
    throw new BadRequestError("EXAM_BAND_CONVERSION_INVALID", issues.join(" "));
  }
  return config;
}

export function sameBandConversion(
  a?: IBandConversion | null,
  b?: IBandConversion | null
): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
