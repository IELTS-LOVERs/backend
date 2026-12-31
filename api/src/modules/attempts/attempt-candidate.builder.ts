import type { Types } from "mongoose";
import { env } from "../../config/env.js";
import { NotFoundError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { resolveSyncedPromptDoc } from "../../common/utils/rich-doc.util.js";
import { presignGetObject } from "../../config/minio.js";
import { collectRichDocMediaIds } from "../rich-text/rich-doc.validation.js";
import { MediaModel, type MediaType } from "../media/media.model.js";
import {
  ExamModel,
  type IExam,
  type IQuestionGroup,
  type ExamKind,
} from "../exams/exam.model.js";
import { normalizeExamSectionNumbering } from "../exams/exam-numbering.js";
import type { SerializedSpeakingSupport } from "../exams/exam.mapper.js";
import type { ISpeakingSupport } from "../questions/question.model.js";
import type {
  CandidateExam,
  CandidateExamSection,
  CandidateMediaItem,
  CandidateQuestionGroup,
  RawExamObject,
  RawPopulatedSection,
  SerializedWritingSupport,
} from "./attempt.types.js";

/** TTL for media that is not tied to a live exam (avatars, media library). */
export const DEFAULT_MEDIA_PRESIGN_TTL_SECONDS = 15 * 60;

export interface PresignedMediaMeta {
  url: string;
  type: MediaType;
  originalName: string;
}

const MEDIA_META_BY_MAP = new WeakMap<
  Map<string, string>,
  Map<string, PresignedMediaMeta>
>();

export function getPresignedMediaMeta(
  urlMap: Map<string, string> | undefined,
  mediaId: string
): PresignedMediaMeta | undefined {
  if (!urlMap) return undefined;
  return MEDIA_META_BY_MAP.get(urlMap)?.get(mediaId);
}

export function toRawExamObject(exam: IExam | RawExamObject): RawExamObject {
  if ("toObject" in exam && typeof exam.toObject === "function") {
    return exam.toObject() as unknown as RawExamObject;
  }
  return exam as RawExamObject;
}

export async function loadPopulatedExam(
  examId: Types.ObjectId | string
): Promise<IExam> {
  const exam = await ExamModel.findById(examId).populate([
    { path: "sections.mediaIds", model: "Media" },
    { path: "sections.questionGroups.questions.mediaIds", model: "Media" },
    { path: "listeningAudioMediaId", model: "Media" },
  ]);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  return exam;
}

export function toCandidateMediaItem(
  item: unknown,
  urlMap?: Map<string, string>
): CandidateMediaItem | null {
  if (
    typeof item === "object" &&
    item !== null &&
    "_id" in item &&
    "key" in item &&
    "type" in item
  ) {
    const mediaDoc = item as {
      _id: Types.ObjectId | string;
      key: string;
      type: MediaType;
      originalName?: string;
    };
    const id = mediaDoc._id.toString();
    const presigned = urlMap?.get(id);
    return {
      id,
      url: presigned ?? `${env.PUBLIC_MEDIA_URL}/${mediaDoc.key}`,
      type: mediaDoc.type,
      originalName: mediaDoc.originalName ?? "",
    };
  }

  const fallbackId = extractMediaId(item);
  const meta = fallbackId ? getPresignedMediaMeta(urlMap, fallbackId) : undefined;
  if (fallbackId && meta) {
    return {
      id: fallbackId,
      url: meta.url,
      type: meta.type,
      originalName: meta.originalName,
    };
  }

  return null;
}

/**
 * TTL for exam media: enough to cover the whole attempt plus 6 hours of slack,
 * so an image/audio URL stays valid from start to (grace-period) submit and
 * across a mobile tab being backgrounded or briefly losing network.
 */
export function examMediaPresignTtl(durationMinutes: number): number {
  const MAX_S3_PRESIGN_TTL_SECONDS = 6 * 24 * 3600;
  return Math.min(MAX_S3_PRESIGN_TTL_SECONDS, durationMinutes * 60 + 6 * 3600);
}

/**
 * Read a usable media ObjectId from a question group's `config.imageMediaId`.
 *
 * The id is stored as a plain string inside a Mixed config, so validate the
 * 24-hex shape explicitly (mongoose's isValid would also accept 12-char ids).
 */
export function getGroupConfigImageId(
  group: { config?: Record<string, unknown> } | null | undefined
): string | undefined {
  const raw = group?.config?.imageMediaId;
  if (typeof raw !== "string") return undefined;
  const str = raw.trim();
  return /^[0-9a-fA-F]{24}$/.test(str) ? str : undefined;
}

/** Resolve group-level image (`config.imageMediaId`) from a presigned media urlMap. */
export function resolveGroupImageMedia(
  group: { config?: Record<string, unknown> } | null | undefined,
  mediaUrlMap?: Map<string, string>
): CandidateMediaItem[] {
  const imageId = getGroupConfigImageId(group);
  const imageUrl = imageId ? mediaUrlMap?.get(imageId) : undefined;
  if (!imageId || !imageUrl) return [];

  const imageMeta = getPresignedMediaMeta(mediaUrlMap, imageId);
  return [
    {
      id: imageId,
      url: imageUrl,
      type: imageMeta?.type ?? "image",
      originalName: imageMeta?.originalName ?? "",
    },
  ];
}

export function isGroupSampleVisible(
  config: Record<string, unknown> | undefined,
  includePostSubmit: boolean,
  examKind: ExamKind = "mock"
): boolean {
  const vis =
    typeof config?.sampleVisibility === "string"
      ? config.sampleVisibility
      : "after_submit";
  if (vis === "hidden") return false;
  if (vis === "during_practice" && examKind === "practice") return true;
  return includePostSubmit;
}

/**
 * Collect media ObjectIds referenced by an exam.
 *
 * Live attempts (`includePostSubmitContent: false`, the default) ONLY scan
 * candidate-visible docs (`sections[].instructionsDoc`, `sections[].passageDoc`,
 * `questionGroups[].instructionsDoc`, `config.templateDoc`, `questions[].promptDoc`)
 * plus section/question mediaIds and listeningAudioMediaId — NEVER post-submit
 * fields (`explanationDoc`, `solutionNotesDoc`, `solutionDocumentMediaId`,
 * `vocabularyItems`). Sample fields (`sampleAnswerDoc`, `sampleAnswerImageMediaId`)
 * obey `sampleVisibility` (`hidden` never, `during_practice` on practice, else post-submit).
 */
export function collectExamMediaIds(
  exam: IExam,
  options?: { includePostSubmitContent?: boolean; lockPremiumSupport?: boolean }
): string[] {
  const includePostSubmit = options?.includePostSubmitContent === true;
  const lockPremiumSupport = options?.lockPremiumSupport === true;
  const examObj = toRawExamObject(exam) as RawExamObject & {
    sections?: Array<RawPopulatedSection & { questionGroups?: IQuestionGroup[] }>;
  };
  const examKind = ((exam as { kind?: ExamKind }).kind ?? examObj.kind ?? "mock") as ExamKind;
  const ids = new Set<string>();

  const addIfValid = (raw: unknown) => {
    const id = extractMediaId(raw);
    if (id && /^[0-9a-fA-F]{24}$/.test(id)) ids.add(id);
  };

  addIfValid(examObj.listeningAudioMediaId);

  for (const section of examObj.sections ?? []) {
    for (const media of section.mediaIds ?? []) {
      addIfValid(media);
    }
    for (const id of collectRichDocMediaIds(section.instructionsDoc)) ids.add(id);
    for (const id of collectRichDocMediaIds(section.passageDoc)) ids.add(id);

    for (const group of section.questionGroups ?? []) {
      const configImageId = getGroupConfigImageId(group);
      if (configImageId) ids.add(configImageId);
      addIfValid(group.config?.introAudioMediaId);
      for (const id of collectRichDocMediaIds(group.instructionsDoc)) ids.add(id);
      for (const id of collectRichDocMediaIds(group.config?.templateDoc)) ids.add(id);
      if (
        !lockPremiumSupport &&
        isGroupSampleVisible(group.config, includePostSubmit, examKind)
      ) {
        for (const id of collectRichDocMediaIds(group.config?.sampleAnswerDoc)) ids.add(id);
        addIfValid(group.config?.sampleAnswerImageMediaId);
      }

      for (const question of group.questions ?? []) {
        for (const media of question.mediaIds ?? []) {
          addIfValid(media);
        }
        for (const id of collectRichDocMediaIds(question.promptDoc)) ids.add(id);
        if (
          examKind === "practice" &&
          !lockPremiumSupport &&
          question.speakingSupport
        ) {
          addIfValid(question.speakingSupport.sampleAnswerAudioMediaId);
          for (const id of collectRichDocMediaIds(question.speakingSupport.sampleAnswerDoc)) {
            ids.add(id);
          }
        }
        if (includePostSubmit) {
          for (const id of collectRichDocMediaIds(question.explanationDoc)) ids.add(id);
        }
      }
    }
  }

  if (includePostSubmit && examObj.postSubmissionResources) {
    const res = examObj.postSubmissionResources;
    addIfValid(res.solutionDocumentMediaId);
    for (const id of collectRichDocMediaIds(res.solutionNotesDoc)) ids.add(id);
    for (const item of res.vocabularyItems ?? []) {
      addIfValid(item.audioMediaId);
      addIfValid(item.imageMediaId);
    }
  }

  return [...ids];
}

export function buildRichMediaRecord(
  mediaIds: Iterable<string>,
  urlMap?: Map<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!urlMap) return result;
  for (const id of mediaIds) {
    const url = urlMap.get(id);
    if (url) result[id] = url;
  }
  return result;
}

/**
 * Resolve presigned GET URLs for an arbitrary list of media ObjectIds, keyed
 * by media id.
 */
export async function presignMediaIds(
  rawIds: string[],
  ttlSeconds: number
): Promise<Map<string, string>> {
  const ids = Array.from(
    new Set(rawIds.filter((id) => /^[0-9a-fA-F]{24}$/.test(id)))
  );
  const urlMap = new Map<string, string>();
  const metaMap = new Map<string, PresignedMediaMeta>();

  if (ids.length === 0) {
    MEDIA_META_BY_MAP.set(urlMap, metaMap);
    return urlMap;
  }

  const mediaDocs = await MediaModel.find({ _id: { $in: ids } }).select(
    "key type originalName"
  );

  await Promise.all(
    mediaDocs.map(async (doc) => {
      const mediaDoc = doc as unknown as {
        _id: Types.ObjectId;
        key?: string;
        type?: MediaType;
        originalName?: string;
      };
      const key = mediaDoc.key;
      if (!key) return;
      const url = await presignGetObject(key, ttlSeconds);
      if (url) {
        const id = mediaDoc._id.toString();
        urlMap.set(id, url);
        metaMap.set(id, {
          url,
          type: mediaDoc.type ?? "image",
          originalName: mediaDoc.originalName ?? "",
        });
      } else {
        logger.warn("media.presign_failed", { mediaId: doc._id.toString(), key });
      }
    })
  );

  MEDIA_META_BY_MAP.set(urlMap, metaMap);
  return urlMap;
}

/**
 * Resolve presigned GET URLs for every media in the exam, keyed by media id.
 * Missing/unpresignable media are simply absent from the map (the caller then
 * falls back to the legacy static URL).
 */
export async function presignMediaMap(
  exam: IExam,
  ttlSeconds: number,
  options?: { includePostSubmitContent?: boolean; lockPremiumSupport?: boolean }
): Promise<Map<string, string>> {
  const ids = collectExamMediaIds(exam, options);
  return presignMediaIds(ids, ttlSeconds);
}

export function computeRemainingSeconds(
  expiresAt: Date,
  now: number = Date.now()
): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now) / 1000));
}

/** Collect all question IDs from a candidate exam. */
export function collectCandidateQuestionIds(exam: CandidateExam): string[] {
  return exam.sections.flatMap((section) =>
    (section.questionGroups ?? []).flatMap((group) => group.questions.map((q) => q.id))
  );
}

export function shuffleQuestionIds(questionIds: string[], seed: number): string[] {
  const result = [...questionIds];
  let state = seed >>> 0 || 1;

  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };

  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }

  return result;
}

export function applyQuestionOrder(exam: CandidateExam, order: string[]): CandidateExam {
  if (order.length === 0) return exam;

  const position = new Map(order.map((id, index) => [id, index]));

  const sortByIdPosition = <T extends { id: string }>(items: T[]): T[] =>
    [...items].sort((a, b) => {
      const positionA = position.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const positionB = position.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return positionA - positionB;
    });

  return {
    ...exam,
    sections: exam.sections.map((section) => ({
      ...section,
      questionGroups: (section.questionGroups ?? []).map((group) => ({
        ...group,
        questions: sortByIdPosition(group.questions),
      })),
    })),
  };
}

/**
 * FIX-18: display-relevant config keys that are safe to expose to candidates.
 * Everything else (including any future answer-key-like fields) is dropped.
 */
export const GROUP_CONFIG_WHITELIST = new Set<string>([
  "options",
  "maxSelections",
  "headingsPool",
  "paragraphLabels",
  "featuresPool",
  "endingsPool",
  "allowReuse",
  "allowChangeAnswer",
  "template",
  "templateDoc",
  "maxWords",
  "allowNumbers",
  "wordLimitText",
  "optionsPool",
  "imageMediaId",
  "labels",
  "minWords",
  "writingTaskType",
  "sampleVisibility",
  "bandDescriptors",
  "topics",
  "cueCard",
  "bulletPoints",
  "prepTimeSeconds",
  "speakTimeSeconds",
  "answerTimeSeconds",
  "introAudioMediaId",
  "questions",
]);

const POST_SUBMIT_CONFIG_KEYS = new Set<string>([
  "sampleAnswer",
  "sampleAnswerDoc",
  "sampleAnswerImageMediaId",
]);

export function stripGroupConfig(
  config: Record<string, unknown>,
  includePostSubmitContent = false,
  opts?: { examKind?: ExamKind; lockPremiumSupport?: boolean }
): Record<string, unknown> {
  const showSample =
    opts?.lockPremiumSupport === true
      ? false
      : isGroupSampleVisible(
          config,
          includePostSubmitContent,
          opts?.examKind ?? "mock"
        );
  const safe: Record<string, unknown> = {};
  for (const key of Object.keys(config)) {
    if (
      GROUP_CONFIG_WHITELIST.has(key) ||
      (showSample && POST_SUBMIT_CONFIG_KEYS.has(key))
    ) {
      safe[key] = config[key];
    }
  }
  return safe;
}

export function buildCandidateQuestionGroups(
  groups: IQuestionGroup[],
  urlMap?: Map<string, string>,
  includePostSubmitContent = false,
  opts?: { examKind?: ExamKind; lockPremiumSupport?: boolean }
): CandidateQuestionGroup[] {
  return groups.map((group) => {
    const groupMedia = resolveGroupImageMedia(group, urlMap);
    const strippedConfig = stripGroupConfig(
      group.config ?? {},
      includePostSubmitContent,
      opts
    );
    const sampleImgId = extractMediaId(strippedConfig.sampleAnswerImageMediaId);
    if (sampleImgId && /^[0-9a-fA-F]{24}$/.test(sampleImgId)) {
      const sampleImgUrl = urlMap?.get(sampleImgId);
      if (sampleImgUrl) {
        strippedConfig.sampleAnswerImageUrl = sampleImgUrl;
      }
    }
    const introAudioId = extractMediaId(strippedConfig.introAudioMediaId);
    if (introAudioId && /^[0-9a-fA-F]{24}$/.test(introAudioId)) {
      const introAudioUrl = urlMap?.get(introAudioId);
      if (introAudioUrl) {
        strippedConfig.introAudioUrl = introAudioUrl;
      }
    }
    const isPractice = (opts?.examKind ?? "mock") === "practice";

    return {
      id: group._id?.toString() ?? "",
      groupType: group.groupType,
      instructions: group.instructions ?? "",
      instructionsDoc: group.instructionsDoc ?? null,
      config: strippedConfig,
      media: groupMedia,
      questions: (group.questions ?? []).map((q) => {
        const qMedia = (q.mediaIds ?? [])
          .map((item) => toCandidateMediaItem(item, urlMap))
          .filter((m): m is CandidateMediaItem => m !== null);
        const qMediaIds = (q.mediaIds ?? []).map(extractMediaId);
        const speakingSupport =
          isPractice && !opts?.lockPremiumSupport
            ? serializeCandidateSpeakingSupport(q.speakingSupport, urlMap)
            : undefined;
        return {
          id: q._id?.toString() ?? "",
          questionNumber: q.questionNumber,
          prompt: q.prompt ?? "",
          promptDoc:
            resolveSyncedPromptDoc(q.prompt, q.promptDoc, group.groupType) ?? null,
          points: q.points ?? 1,
          mediaIds: qMediaIds,
          media: qMedia,
          ...(speakingSupport ? { speakingSupport } : {}),
        };
      }),
    };
  });
}

function toPlainValue<T>(value: T): T {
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

function serializeCandidateSpeakingSupport(
  raw: ISpeakingSupport | null | undefined,
  mediaUrlMap?: Map<string, string>
): SerializedSpeakingSupport | undefined {
  if (!raw) return undefined;
  const plain = toPlainValue(raw);
  const audioId = extractMediaId(plain.sampleAnswerAudioMediaId);
  const audioUrl = audioId ? mediaUrlMap?.get(audioId) : undefined;
  const builderPlain = plain.builder ? toPlainValue(plain.builder) : undefined;
  const builder = builderPlain
    ? {
        ...(builderPlain.directAnswer !== undefined
          ? { directAnswer: builderPlain.directAnswer }
          : {}),
        ...(builderPlain.reason !== undefined ? { reason: builderPlain.reason } : {}),
        ...(builderPlain.example !== undefined ? { example: builderPlain.example } : {}),
        ...(builderPlain.conclusion !== undefined
          ? { conclusion: builderPlain.conclusion }
          : {}),
      }
    : undefined;

  const serialized: SerializedSpeakingSupport = {
    ...(plain.sampleAnswerText !== undefined
      ? { sampleAnswerText: plain.sampleAnswerText }
      : {}),
    ...(plain.sampleAnswerDoc ? { sampleAnswerDoc: plain.sampleAnswerDoc } : {}),
    ...(audioId && /^[0-9a-fA-F]{24}$/.test(audioId)
      ? { sampleAnswerAudioMediaId: audioId }
      : {}),
    ...(audioUrl ? { sampleAnswerAudioUrl: audioUrl } : {}),
    ...(Array.isArray(plain.sampleSentenceTimings)
      ? {
          sampleSentenceTimings: plain.sampleSentenceTimings.map((t) => {
            const tp = toPlainValue(t);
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

function serializeCandidateWritingSupport(
  raw: NonNullable<IExam["lessonContent"]>["writingSupport"]
): SerializedWritingSupport | undefined {
  if (!raw) return undefined;
  const plain = toPlainValue(raw);
  const collocations = (plain.collocations ?? []).map((col) => {
    const c = toPlainValue(col);
    const idStr = c._id ? String(c._id) : "";
    return {
      id: idStr,
      ...(idStr ? { _id: idStr } : {}),
      phrase: c.phrase,
      ...(c.meaningVi !== undefined ? { meaningVi: c.meaningVi } : {}),
      ...(c.example !== undefined ? { example: c.example } : {}),
      ...(c.topic !== undefined ? { topic: c.topic } : {}),
    };
  });
  const outlineTips = plain.outlineTips
    ? {
        ...(plain.outlineTips.task1 ? { task1: [...plain.outlineTips.task1] } : {}),
        ...(plain.outlineTips.task2 ? { task2: [...plain.outlineTips.task2] } : {}),
      }
    : undefined;
  return {
    collocations,
    ...(outlineTips && (outlineTips.task1 || outlineTips.task2) ? { outlineTips } : {}),
  };
}

/**
 * Whitelist-serializes a populated exam for the candidate, guaranteeing that
 * `acceptedAnswers` and `explanation` can never leak. Post-submission content
 * (`transcript`, `sampleAnswer`) is omitted during live attempts and included
 * only when `includePostSubmitContent: true` (post-submit review).
 */
export function buildCandidateExam(
  exam: IExam,
  urlMap?: Map<string, string>,
  options?: { includePostSubmitContent?: boolean; lockPremiumSupport?: boolean }
): CandidateExam {
  const includePostSubmit = options?.includePostSubmitContent === true;
  const lockPremiumSupport = options?.lockPremiumSupport === true;
  const examObj = toRawExamObject(exam);
  const examKind = (exam.kind ?? examObj.kind ?? "mock") as ExamKind;
  const isPractice = examKind === "practice";
  const listeningIntroEndSeconds =
    isPractice
      ? (exam.practiceFlow?.listeningIntroEndSeconds ??
        examObj.practiceFlow?.listeningIntroEndSeconds)
      : undefined;
  const normalizedSections = normalizeExamSectionNumbering(
    examObj.sections ?? []
  ).sections;

  const listeningAudio = examObj.listeningAudioMediaId
    ? toCandidateMediaItem(examObj.listeningAudioMediaId, urlMap)
    : null;

  const candidateDocMediaIds = new Set<string>();
  for (const section of normalizedSections) {
    for (const id of collectRichDocMediaIds(section.instructionsDoc)) {
      candidateDocMediaIds.add(id);
    }
    for (const id of collectRichDocMediaIds(section.passageDoc)) {
      candidateDocMediaIds.add(id);
    }
    for (const group of section.questionGroups ?? []) {
      for (const id of collectRichDocMediaIds(group.instructionsDoc)) {
        candidateDocMediaIds.add(id);
      }
      for (const id of collectRichDocMediaIds(group.config?.templateDoc)) {
        candidateDocMediaIds.add(id);
      }
      if (
        !lockPremiumSupport &&
        isGroupSampleVisible(group.config, includePostSubmit, examKind)
      ) {
        for (const id of collectRichDocMediaIds(group.config?.sampleAnswerDoc)) {
          candidateDocMediaIds.add(id);
        }
        const sampleImgId = extractMediaId(group.config?.sampleAnswerImageMediaId);
        if (sampleImgId && /^[0-9a-fA-F]{24}$/.test(sampleImgId)) {
          candidateDocMediaIds.add(sampleImgId);
        }
      }
      for (const q of group.questions ?? []) {
        for (const id of collectRichDocMediaIds(q.promptDoc)) {
          candidateDocMediaIds.add(id);
        }
        if (isPractice && !lockPremiumSupport && q.speakingSupport?.sampleAnswerDoc) {
          for (const id of collectRichDocMediaIds(q.speakingSupport.sampleAnswerDoc)) {
            candidateDocMediaIds.add(id);
          }
        }
      }
    }
  }
  const richMedia = buildRichMediaRecord(candidateDocMediaIds, urlMap);
  const rawDiscipline = isPractice
    ? toPlainValue(exam.writingDiscipline ?? examObj.writingDiscipline)
    : undefined;
  const writingDiscipline =
    rawDiscipline &&
    (rawDiscipline.blockClipboard !== undefined ||
      rawDiscipline.timeLimitMinutes !== undefined)
      ? {
          ...(rawDiscipline.blockClipboard !== undefined
            ? { blockClipboard: rawDiscipline.blockClipboard }
            : {}),
          ...(rawDiscipline.timeLimitMinutes !== undefined
            ? { timeLimitMinutes: rawDiscipline.timeLimitMinutes }
            : {}),
        }
      : undefined;
  const writingSupport = isPractice
    ? serializeCandidateWritingSupport(
        exam.lessonContent?.writingSupport ?? examObj.lessonContent?.writingSupport
      )
    : undefined;

  return {
    id: examObj._id.toString(),
    title: examObj.title,
    kind: examKind,
    scoringMode:
      exam.scoringMode ?? (isPractice ? "raw" : "band"),
    disableTextSelection: exam.disableTextSelection ?? false,
    ...(isPractice && typeof listeningIntroEndSeconds === "number"
      ? { listeningIntroEndSeconds }
      : {}),
    ...(listeningAudio ? { listeningAudio } : {}),
    ...(isPractice && writingDiscipline ? { writingDiscipline } : {}),
    ...(isPractice && writingSupport ? { writingSupport } : {}),
    ...(Object.keys(richMedia).length > 0 ? { richMedia } : {}),
    sections: normalizedSections.map((section: RawPopulatedSection): CandidateExamSection => {
      const sectionMedia = (section.mediaIds ?? [])
        .map((item) => toCandidateMediaItem(item, urlMap))
        .filter((m): m is CandidateMediaItem => m !== null);
      const sectionMediaIds = (section.mediaIds ?? []).map(extractMediaId);

      const candidateGroups = buildCandidateQuestionGroups(
        section.questionGroups ?? [],
        urlMap,
        includePostSubmit,
        { examKind, lockPremiumSupport }
      );

      return {
        id: section._id?.toString() ?? "",
        skill: section.skill,
        part: section.part,
        title: section.title,
        instructions: section.instructions ?? null,
        instructionsDoc: section.instructionsDoc ?? null,
        passageText: section.passageText ?? null,
        passageDoc: section.passageDoc ?? null,
        transcript: includePostSubmit ? (section.transcript ?? null) : null,
        ...(isPractice && typeof section.audioIntroEndSeconds === "number"
          ? { audioIntroEndSeconds: section.audioIntroEndSeconds }
          : {}),
        mediaIds: sectionMediaIds,
        media: sectionMedia,
        questionGroups: candidateGroups,
      };
    }),
  };
}
