import { resolveLessonSteps } from "../lesson/resolve-lesson-steps.js";
import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  defaultThresholdsForSkill,
  normalizeBandConversion,
} from "../../common/utils/band-conversion.js";
import { resolveBannerUrl } from "../../common/utils/banner-url.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { countExamPoints } from "../../common/utils/exam-points.util.js";
import {
  hasRichContent,
} from "../../common/utils/lesson-steps.util.js";
import { logger } from "../../common/utils/logger.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { assertOwnership } from "../../common/utils/ownership.util.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { env } from "../../config/env.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import {
  buildCandidateExam,
  buildRichMediaRecord,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaIds,
  presignMediaMap,
  toCandidateMediaItem,
} from "../attempts/attempt-candidate.builder.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import type { CandidateMediaItem } from "../attempts/attempt.types.js";
import {
  buildCollectionPremiumMap,
  isExamPremiumForPractice,
} from "../practice/exam-tier.js";
import { UserModel } from "../users/user.model.js";
import { normalizeExamSectionNumbering } from "./exam-numbering.js";
import {
  canStudentAccessExam,
  findOwnedExam,
  getAssignedExamIds,
} from "./exam.access.js";
import {
  buildCollectionFilter,
  collectExamReferencedMediaIds,
  collectExamRichDocMediaIds,
  collectExamSkills,
  compareExamTitles,
  examContentSignature,
  examKindFilter,
  examPurposeFilter,
  getDefaultSectionTitle,
  mapBandConversionInput,
  mapCurriculumInput,
  mapLessonContentInput,
  mapPracticeFlowInput,
  mapResourcesInput,
  mapSections,
  mapVocabularyItemInput,
  mapWritingDisciplineInput,
  normalizeTopicTags,
  sameBandConversion,
  serializeLessonContent,
  serializePostSubmissionResources,
  serializeQuestionGroup,
  toSafeObjectId,
  toStoredBannerUrl,
} from "./exam.mapper.js";
import {
  ExamModel,
  type ExamKind,
  type ExamScoringMode,
  type IBandConversion,
  type IExam,
  type IExamCurriculum,
  type IExamPostSubmissionResources,
} from "./exam.model.js";
import { validateExamReadyForPublish } from "./exam.publish-validator.js";
import {
  EXAM_LIST_SORTS,
  type ExamDetail,
  type ExamFilter,
  type ExamListItem,
  type ExamSectionDetail,
  type ExamSummary,
  type ListExamsFilters,
  type StudentExamDetail,
  type UpdateExamLessonResult,
} from "./exam.types.js";
import {
  collectRichDocMediaIds,
  type CreateExamBody,
  type ReorderCurriculumBody,
  type UpdateExamBody,
  type UpdateExamCurriculumBody,
  type UpdateExamLessonBody,
  type UpdateExamMetadataBody,
  type UpdateExamResourcesBody,
} from "./exam.validation.js";

export * from "./exam-lifecycle.service.js";
export { canStudentAccessExam, getAssignedExamIds };
export * from "./exam.types.js";
export * from "./exam.mapper.js";
export * from "./exam.publish-validator.js";
export { assertOwnership, countExamPoints };

export interface ResolvedExamScoring {
  shouldRecomputeScoring: boolean;
  nextScoringMode: ExamScoringMode;
  nextBandConversion: IBandConversion | undefined;
}

export interface ApplyExamMetadataResolved {
  kindChanged: boolean;
  nextKind: ExamKind;
  nextListeningAudioMediaId: Types.ObjectId | undefined;
  scoring: ResolvedExamScoring;
  nextCurriculum?: IExamCurriculum;
  applyCurriculum?: boolean;
  nextOpenAt?: Date;
  nextCloseAt?: Date;
}

async function validateExamKindChange(
  exam: IExam,
  newKind: ExamKind | undefined
): Promise<{ nextKind: ExamKind; kindChanged: boolean; hasAttempt?: boolean }> {
  const kindChanged = newKind !== undefined && newKind !== exam.kind;
  if (!kindChanged) {
    return { nextKind: exam.kind, kindChanged: false };
  }

  if (exam.status !== "draft") {
    throw new BadRequestError(
      "EXAM_KIND_IMMUTABLE",
      "Không thể thay đổi loại đề thi sau khi đã xuất bản."
    );
  }

  const [hasAssignment, hasAttempt] = await Promise.all([
    AssignmentModel.exists({ examId: exam._id }),
    AttemptModel.exists({ examId: exam._id }),
  ]);
  if (hasAssignment || hasAttempt) {
    throw new BadRequestError(
      "EXAM_KIND_IMMUTABLE",
      "Không thể thay đổi loại đề thi sau khi đã có bài tập hoặc lượt làm bài."
    );
  }

  return { nextKind: newKind, kindChanged: true, hasAttempt: false };
}

function resolveListeningAudioMediaId(
  value: string | null | undefined,
  fallback: Types.ObjectId | undefined
): Types.ObjectId | undefined {
  if (value === undefined) return fallback;
  return toSafeObjectId(value);
}

export async function resolveExamScoringUpdate(
  exam: Pick<IExam, "kind" | "scoringMode" | "bandConversion">,
  data: Pick<UpdateExamBody, "scoringMode" | "bandConversion">,
  nextKind: ExamKind,
  kindChanged: boolean,
  checkHasAttempt: () => Promise<boolean>
): Promise<ResolvedExamScoring> {
  const shouldRecomputeScoring =
    data.scoringMode !== undefined ||
    data.bandConversion !== undefined ||
    kindChanged;

  if (!shouldRecomputeScoring) {
    return {
      shouldRecomputeScoring: false,
      nextScoringMode: exam.scoringMode,
      nextBandConversion: exam.bandConversion,
    };
  }

  const nextScoringMode: ExamScoringMode =
    nextKind === "practice"
      ? "raw"
      : data.scoringMode ?? (kindChanged ? "band" : exam.scoringMode ?? "band");
  const nextBandConversion =
    nextKind === "mock" && nextScoringMode === "band"
      ? data.bandConversion !== undefined
        ? mapBandConversionInput(data.bandConversion) ?? normalizeBandConversion()
        : normalizeBandConversion(exam.bandConversion)
      : undefined;

  const scoringConfigChanged =
    nextScoringMode !== exam.scoringMode ||
    !sameBandConversion(nextBandConversion, exam.bandConversion);

  if (scoringConfigChanged && (await checkHasAttempt())) {
    logger.info("exam.scoring_updated_with_attempts", {
      nextScoringMode,
    });
  }

  return {
    shouldRecomputeScoring: true,
    nextScoringMode,
    nextBandConversion,
  };
}

export function applyExamMetadataFields(
  exam: IExam,
  data: UpdateExamMetadataBody | UpdateExamBody,
  resolved: ApplyExamMetadataResolved
): void {
  if (resolved.nextKind === "practice" && (data.purpose ?? exam.purpose) === "placement") {
    throw new BadRequestError("VALIDATION_ERROR", "Đề kiểm tra đầu vào không thể có loại bài luyện tập.");
  }
  if (resolved.kindChanged) exam.kind = resolved.nextKind;
  if (data.purpose !== undefined) exam.purpose = data.purpose;
  if (data.discussionEnabled !== undefined) exam.discussionEnabled = data.discussionEnabled;
  if (data.title !== undefined) exam.title = data.title;
  if (data.description !== undefined) exam.description = data.description ?? undefined;
  if (data.bannerUrl !== undefined) exam.bannerUrl = toStoredBannerUrl(data.bannerUrl);
  if (data.disableTextSelection !== undefined) {
    exam.disableTextSelection = data.disableTextSelection;
  }
  if (data.listeningAudioMediaId !== undefined) {
    exam.listeningAudioMediaId = resolved.nextListeningAudioMediaId;
  }
  if (data.isPremium !== undefined) {
    exam.isPremium = data.isPremium;
  }
  if (data.difficulty !== undefined) exam.difficulty = data.difficulty ?? undefined;
  if (data.targetBandRange !== undefined) exam.targetBandRange = data.targetBandRange ?? undefined;
  if (resolved.scoring.shouldRecomputeScoring) {
    exam.scoringMode = resolved.scoring.nextScoringMode;
    exam.bandConversion = resolved.scoring.nextBandConversion;
  }
  if (resolved.applyCurriculum || data.curriculum !== undefined) {
    exam.curriculum = resolved.applyCurriculum
      ? resolved.nextCurriculum
      : mapCurriculumInput(data.curriculum);
  }
  if (data.topicTags !== undefined) {
    exam.topicTags =
      data.topicTags === null ? undefined : normalizeTopicTags(data.topicTags);
  }
  if (data.writingDiscipline !== undefined) {
    exam.writingDiscipline =
      data.writingDiscipline === null
        ? undefined
        : mapWritingDisciplineInput(data.writingDiscipline);
  }
  if (data.postSubmissionResources !== undefined) {
    exam.postSubmissionResources = mapResourcesInput(data.postSubmissionResources);
  }
  if (data.openAt !== undefined) {
    exam.openAt = resolved.nextOpenAt ?? (data.openAt ? new Date(data.openAt) : undefined);
  }
  if (data.closeAt !== undefined) {
    exam.closeAt =
      resolved.nextCloseAt ?? (data.closeAt ? new Date(data.closeAt) : undefined);
  }
}

export async function create(data: CreateExamBody, userId: string): Promise<ExamSummary> {
  const kind = data.kind ?? data.type ?? "mock";
  const scoringMode: ExamScoringMode =
    kind === "practice" ? "raw" : data.scoringMode ?? "band";
  const bandConversion =
    kind === "mock" && scoringMode === "band"
      ? mapBandConversionInput(data.bandConversion) ?? normalizeBandConversion()
      : undefined;

  const mappedSections = mapSections(data.sections);
  const mappedResources = mapResourcesInput(data.postSubmissionResources);
  const normalizedTopicTags =
    data.topicTags !== undefined && data.topicTags !== null
      ? normalizeTopicTags(data.topicTags)
      : undefined;
  const mappedWritingDiscipline = mapWritingDisciplineInput(data.writingDiscipline);
  const listeningAudioMediaId = toSafeObjectId(data.listeningAudioMediaId);
  const richMediaIds = collectExamReferencedMediaIds({
    listeningAudioMediaId,
    sections: mappedSections,
    postSubmissionResources: mappedResources,
  }).map((id) => new mongoose.Types.ObjectId(id));

  const exam = await ExamModel.create({
    title: data.title,
    description: data.description ?? undefined,
    bannerUrl: toStoredBannerUrl(data.bannerUrl),
    kind,
    purpose: data.purpose ?? "standard",
    discussionEnabled: data.discussionEnabled ?? true,
    scoringMode,
    bandConversion,
    disableTextSelection: data.disableTextSelection ?? false,
    listeningAudioMediaId,
    isPremium: data.isPremium ?? false,
    ...(data.difficulty ? { difficulty: data.difficulty } : {}),
    ...(data.targetBandRange ? { targetBandRange: data.targetBandRange } : {}),
    curriculum: mapCurriculumInput(data.curriculum),
    ...(normalizedTopicTags !== undefined ? { topicTags: normalizedTopicTags } : {}),
    ...(mappedWritingDiscipline !== undefined
      ? { writingDiscipline: mappedWritingDiscipline }
      : {}),
    postSubmissionResources: mappedResources,
    richMediaIds,
    durationMinutes: data.durationMinutes,
    sections: mappedSections,
    status: "draft",
    openAt: data.openAt ? new Date(data.openAt) : undefined,
    closeAt: data.closeAt ? new Date(data.closeAt) : undefined,
    createdBy: new mongoose.Types.ObjectId(userId),
  });

  return {
    id: exam._id.toString(),
    title: exam.title,
    durationMinutes: exam.durationMinutes,
    status: exam.status,
    kind: exam.kind,
    purpose: exam.purpose ?? "standard",
    discussionEnabled: exam.discussionEnabled ?? true,
    scoringMode: exam.scoringMode,
    bandConversion: exam.bandConversion,
    disableTextSelection: exam.disableTextSelection ?? false,
    isPremium: exam.isPremium ?? false,
    ...(exam.difficulty ? { difficulty: exam.difficulty } : {}),
    ...(exam.targetBandRange ? { targetBandRange: exam.targetBandRange } : {}),
    curriculum: exam.curriculum,
    ...(exam.topicTags !== undefined ? { topicTags: exam.topicTags } : {}),
    ...(exam.stats !== undefined ? { stats: exam.stats } : {}),
    ...(exam.writingDiscipline !== undefined
      ? { writingDiscipline: exam.writingDiscipline }
      : {}),
    sectionsCount: exam.sections.length,
    type: exam.kind,
  };
}

export async function list(
  userId: string,
  role: string,
  filters: ListExamsFilters
): Promise<{
  exams: ExamListItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}> {
  const {
    status,
    kind,
    purpose,
    type,
    skill,
    collectionName,
    hasCollection,
    search,
    sort,
    page,
    limit,
  } = filters;
  const requestedKind = kind ?? type;
  const query: ExamFilter = {};

  if (role === "student") {
    query.status = "published";
    query._id = { $in: await getAssignedExamIds(userId) };
    if (requestedKind) query.kind = examKindFilter(requestedKind);
  } else {
    if (role !== "admin") query.createdBy = userId;
    if (status) query.status = status;
    if (requestedKind) query.kind = examKindFilter(requestedKind);
  }

  if (skill) query["sections.skill"] = skill;
  if (purpose) query.purpose = examPurposeFilter(purpose);

  // `collectionName` and `search` each need their own `$or`; keep them under
  // `$and` so one never overwrites the other.
  const and: Array<Record<string, unknown>> = [];
  if (collectionName?.trim()) {
    and.push(buildCollectionFilter(collectionName));
  }
  if (hasCollection === "true") {
    and.push({ "curriculum.collectionName": { $exists: true, $nin: [null, ""] } });
  } else if (hasCollection === "false") {
    and.push({
      $or: [
        { "curriculum.collectionName": { $exists: false } },
        { "curriculum.collectionName": null },
        { "curriculum.collectionName": "" },
      ],
    });
  }
  if (search?.trim()) {
    const matcher = new RegExp(escapeRegExp(search.trim()), "i");
    and.push({
      $or: [{ title: matcher }, { "curriculum.collectionName": matcher }],
    });
  }
  if (and.length > 0) query.$and = and;

  const sortSpec = EXAM_LIST_SORTS[sort ?? "date_desc"];
  let examsQuery = ExamModel.find(query).select(
    "-sections.passageDoc -sections.instructionsDoc -sections.transcript -sections.mediaIds -sections.questionGroups.instructionsDoc -sections.questionGroups.questions.promptDoc -sections.questionGroups.questions.explanationDoc -postSubmissionResources.solutionNotesDoc -lessonContent"
  );

  // `numericOrdering` makes Mongo sort "CAM 8" before "CAM 9"/"CAM 10" across
  // the whole result set (not just the current page).
  if (sort === "title_asc" || sort === "title_desc" || sort === "collection_asc") {
    examsQuery = examsQuery.collation({ locale: "en", numericOrdering: true });
  }

  const [exams, total] = await Promise.all([
    examsQuery
      .sort(sortSpec)
      .skip((page - 1) * limit)
      .limit(limit),
    ExamModel.countDocuments(query),
  ]);

  // Mongo compares titles lexicographically; re-sort the page naturally for the
  // alphabet modes so CAM 8 comes before CAM 9/CAM 10.
  if (sort === "title_asc" || sort === "title_desc") {
    const direction = sort === "title_asc" ? 1 : -1;
    exams.sort((a, b) => direction * compareExamTitles(a.title, b.title));
  }

  // Teacher/admin views need to know whether each exam can be deleted or edited.
  // One extra pair of queries per page (never per row), skipped for students.
  const attemptStats = new Map<string, { total: number; active: number }>();
  const assignedIds = new Set<string>();

  if (role !== "student" && exams.length > 0) {
    const examIds = exams.map((exam) => exam._id);
    const [attemptRows, assigned] = await Promise.all([
      AttemptModel.aggregate<{
        _id: Types.ObjectId;
        total: number;
        active: number;
      }>([
        { $match: { examId: { $in: examIds } } },
        {
          $group: {
            _id: "$examId",
            total: { $sum: 1 },
            active: {
              $sum: { $cond: [{ $eq: ["$status", "in_progress"] }, 1, 0] },
            },
          },
        },
      ]),
      AssignmentModel.distinct("examId", { examId: { $in: examIds } }),
    ]);
    for (const row of attemptRows) {
      attemptStats.set(row._id.toString(), {
        total: row.total,
        active: row.active,
      });
    }
    assigned.forEach((id) => assignedIds.add(String(id)));
  }

  return {
    exams: exams.map((exam) => {
      const id = exam._id.toString();
      return {
        id,
        title: exam.title,
        durationMinutes: exam.durationMinutes,
        status: exam.status,
        kind: exam.kind ?? "mock",
        purpose: exam.purpose ?? "standard",
        discussionEnabled: exam.discussionEnabled ?? true,
        scoringMode:
          (exam.kind ?? "mock") === "practice"
            ? "raw"
            : exam.scoringMode ?? "band",
        bandConversion: exam.kind === "practice" ? undefined : exam.bandConversion,
        isPremium: exam.isPremium ?? false,
        ...(exam.difficulty ? { difficulty: exam.difficulty } : {}),
        ...(exam.targetBandRange ? { targetBandRange: exam.targetBandRange } : {}),
        curriculum: exam.curriculum,
        ...(exam.topicTags !== undefined ? { topicTags: exam.topicTags } : {}),
        ...(exam.stats !== undefined ? { stats: exam.stats } : {}),
        ...(exam.writingDiscipline !== undefined
          ? { writingDiscipline: exam.writingDiscipline }
          : {}),
        sectionsCount: exam.sections?.length ?? 0,
        skills: collectExamSkills(exam.sections),
        createdAt: exam.createdAt,
        type: exam.kind ?? "mock",
        ...(role !== "student"
          ? {
              hasAttempts: attemptStats.has(id),
              hasAssignments: assignedIds.has(id),
              attemptsCount: attemptStats.get(id)?.total ?? 0,
              activeAttemptsCount: attemptStats.get(id)?.active ?? 0,
            }
          : {}),
        contentRevision: exam.contentRevision ?? 0,
      };
    }),
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export interface ExamViewerContext {
  accountTier?: "free" | "premium";
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
}

export async function getById(
  id: string,
  userId?: string,
  role?: string,
  actor?: ExamViewerContext
): Promise<ExamDetail | StudentExamDetail> {
  const exam = await loadPopulatedExam(id);

  if (role === "student") {
    const allowed = await canStudentAccessExam(userId!, exam);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học sinh không có quyền truy cập đề thi này."
      );
    }

    let lockPremiumSupport = false;
    if (env.ENABLE_PREMIUM_TIERS) {
      let resolvedTier = actor?.accountTier;
      let resolvedProExpiresAt = actor?.proExpiresAt;
      let resolvedProTrialEndsAt = actor?.proTrialEndsAt;
      if (
        !resolvedTier &&
        userId &&
        (Boolean((UserModel.findById as { mock?: unknown })?.mock) ||
          (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db)))
      ) {
        const userDoc = await UserModel.findById(userId)
          .select("accountTier proExpiresAt proTrialEndsAt")
          .lean();
        resolvedTier = userDoc?.accountTier ?? "free";
        resolvedProExpiresAt = userDoc?.proExpiresAt ?? null;
        resolvedProTrialEndsAt = userDoc?.proTrialEndsAt ?? null;
      }

      const userHasPro = hasProAccess({
        role: "student",
        accountTier: resolvedTier ?? "free",
        proExpiresAt: resolvedProExpiresAt ?? null,
        proTrialEndsAt: resolvedProTrialEndsAt ?? null,
      });

      if (!userHasPro) {
        const assignedIds = await getAssignedExamIds(userId!);
        const hasAssigned = assignedIds.some((assignedId) =>
          assignedId.equals(exam._id)
        );
        let examIsPremium = Boolean(exam.isPremium);
        if (!examIsPremium && exam.curriculum?.collectionName) {
          const colMap = await buildCollectionPremiumMap([
            exam.curriculum.collectionName,
          ]);
          examIsPremium = isExamPremiumForPractice(exam, colMap);
        }

        if (examIsPremium && !hasAssigned) {
          const existingAttempt = await AttemptModel.exists({
            studentId: userId,
            examId: exam._id,
            status: { $in: ["in_progress", "submitted", "expired"] },
          });
          if (!existingAttempt) {
            throw new ForbiddenError(
              "PREMIUM_REQUIRED",
              "Bộ đề này chỉ dành cho tài khoản PRO. Vui lòng nâng cấp để xem nội dung."
            );
          }
        }

        lockPremiumSupport = (exam.kind ?? "mock") === "practice" && !hasAssigned;
      }
    }

    const mediaUrlMap = await presignMediaMap(
      exam,
      examMediaPresignTtl(exam.durationMinutes),
      { includePostSubmitContent: false, lockPremiumSupport }
    );

    return {
      ...buildCandidateExam(exam, mediaUrlMap, { lockPremiumSupport }),
      durationMinutes: exam.durationMinutes,
      status: exam.status,
      kind: exam.kind ?? "mock",
      purpose: exam.purpose ?? "standard",
      discussionEnabled: exam.discussionEnabled ?? true,
      scoringMode:
        (exam.kind ?? "mock") === "practice"
          ? "raw"
          : exam.scoringMode ?? "band",
      bandConversion: exam.kind === "practice" ? undefined : exam.bandConversion,
      curriculum: exam.curriculum,
      contentRevision: exam.contentRevision ?? 0,
      type: exam.kind ?? "mock",
    };
  }

  const mediaUrlMap = await presignMediaMap(
    exam,
    examMediaPresignTtl(exam.durationMinutes),
    { includePostSubmitContent: true }
  );

  if (role !== "student") {
    const extraMediaIds = new Set<string>();
    if (exam.lessonContent) {
      for (const mediaId of collectExamReferencedMediaIds({
        lessonContent: exam.lessonContent,
      })) {
        if (!mediaUrlMap.has(mediaId)) {
          extraMediaIds.add(mediaId);
        }
      }
    }
    for (const section of exam.sections ?? []) {
      for (const group of section.questionGroups ?? []) {
        const sampleImageId = extractMediaId(group.config?.sampleAnswerImageMediaId);
        if (
          sampleImageId &&
          /^[0-9a-fA-F]{24}$/.test(sampleImageId) &&
          !mediaUrlMap.has(sampleImageId)
        ) {
          extraMediaIds.add(sampleImageId);
        }
        const introAudioId = extractMediaId(group.config?.introAudioMediaId);
        if (
          introAudioId &&
          /^[0-9a-fA-F]{24}$/.test(introAudioId) &&
          !mediaUrlMap.has(introAudioId)
        ) {
          extraMediaIds.add(introAudioId);
        }
        for (const docMediaId of collectRichDocMediaIds(group.config?.sampleAnswerDoc)) {
          if (!mediaUrlMap.has(docMediaId)) {
            extraMediaIds.add(docMediaId);
          }
        }
        for (const q of group.questions ?? []) {
          const sampleAudioId = extractMediaId(q.speakingSupport?.sampleAnswerAudioMediaId);
          if (
            sampleAudioId &&
            /^[0-9a-fA-F]{24}$/.test(sampleAudioId) &&
            !mediaUrlMap.has(sampleAudioId)
          ) {
            extraMediaIds.add(sampleAudioId);
          }
          for (const docMediaId of collectRichDocMediaIds(q.speakingSupport?.sampleAnswerDoc)) {
            if (!mediaUrlMap.has(docMediaId)) {
              extraMediaIds.add(docMediaId);
            }
          }
        }
      }
    }
    if (extraMediaIds.size > 0) {
      const extraMap = await presignMediaIds(
        [...extraMediaIds],
        examMediaPresignTtl(exam.durationMinutes)
      );
      for (const [key, url] of extraMap.entries()) {
        mediaUrlMap.set(key, url);
      }
    }
  }

  if (userId && role && role !== "admin" && exam.createdBy?.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
  }

  const [attemptsCount, activeAttemptsCount, hasAssignments, resolvedBannerUrl] =
    await Promise.all([
      AttemptModel.countDocuments({ examId: exam._id }),
      AttemptModel.countDocuments({ examId: exam._id, status: "in_progress" }),
      AssignmentModel.exists({ examId: exam._id }),
      resolveBannerUrl(exam.bannerUrl),
    ]);

  const sections: ExamSectionDetail[] = exam.sections.map((section) => {
    const sectionMediaIds = (section.mediaIds ?? []).map(extractMediaId).filter(Boolean);
    const sectionMedia = (section.mediaIds ?? [])
      .map((item) => toCandidateMediaItem(item, mediaUrlMap))
      .filter((media): media is CandidateMediaItem => media !== null);

    return {
      id: section._id?.toString() ?? "",
      skill: section.skill,
      part: section.part,
      title: section.title?.trim() || getDefaultSectionTitle(section.skill, section.part),
      instructions: section.instructions ?? null,
      instructionsDoc: section.instructionsDoc ?? null,
      passageText: section.passageText ?? null,
      passageDoc: section.passageDoc ?? null,
      transcript: section.transcript ?? null,
      ...(typeof section.audioIntroEndSeconds === "number"
        ? { audioIntroEndSeconds: section.audioIntroEndSeconds }
        : {}),
      mediaIds: sectionMediaIds,
      media: sectionMedia,
      questionGroups: (section.questionGroups ?? []).map((group) =>
        serializeQuestionGroup(group, mediaUrlMap)
      ),
    };
  });
  // Legacy drafts may have duplicated/stale numbers. The editor displays the
  // canonical sequence and writes it back on the next autosave.
  const normalizedSections = normalizeExamSectionNumbering(sections).sections;

  const richMediaIds = new Set(
    collectExamRichDocMediaIds(exam, { includePostSubmitContent: true })
  );
  for (const section of exam.sections ?? []) {
    for (const group of section.questionGroups ?? []) {
      const sampleImageId = extractMediaId(group.config?.sampleAnswerImageMediaId);
      if (sampleImageId && /^[0-9a-fA-F]{24}$/.test(sampleImageId)) {
        richMediaIds.add(sampleImageId);
      }
      for (const q of group.questions ?? []) {
        for (const docMediaId of collectRichDocMediaIds(q.speakingSupport?.sampleAnswerDoc)) {
          richMediaIds.add(docMediaId);
        }
      }
    }
  }
  const richMedia = buildRichMediaRecord(richMediaIds, mediaUrlMap);
  const serializedResources = serializePostSubmissionResources(
    exam.postSubmissionResources,
    mediaUrlMap
  );

  return {
    id: exam._id.toString(),
    title: exam.title,
    description: exam.description ?? null,
    bannerUrl: resolvedBannerUrl ?? null,
    durationMinutes: exam.durationMinutes,
    status: exam.status,
    kind: exam.kind ?? "mock",
    purpose: exam.purpose ?? "standard",
    discussionEnabled: exam.discussionEnabled ?? true,
    scoringMode:
      (exam.kind ?? "mock") === "practice"
        ? "raw"
        : exam.scoringMode ?? "band",
    bandConversion: exam.kind === "practice" ? undefined : exam.bandConversion,
    disableTextSelection: exam.disableTextSelection ?? false,
    listeningAudioMediaId: extractMediaId(exam.listeningAudioMediaId) || null,
    listeningAudio: exam.listeningAudioMediaId
      ? toCandidateMediaItem(exam.listeningAudioMediaId, mediaUrlMap)
      : null,
    isPremium: exam.isPremium ?? false,
    ...(exam.difficulty ? { difficulty: exam.difficulty } : {}),
    ...(exam.targetBandRange ? { targetBandRange: exam.targetBandRange } : {}),
    bandConversionDefaults: {
      listening: defaultThresholdsForSkill("listening"),
      readingAcademic: defaultThresholdsForSkill("reading", "academic"),
      readingGeneral: defaultThresholdsForSkill("reading", "general"),
    },
    curriculum: exam.curriculum,
    ...(exam.topicTags !== undefined ? { topicTags: exam.topicTags } : {}),
    ...(exam.stats !== undefined ? { stats: exam.stats } : {}),
    ...(exam.writingDiscipline !== undefined
      ? { writingDiscipline: exam.writingDiscipline }
      : {}),
    ...(exam.practiceFlow ? { practiceFlow: exam.practiceFlow } : {}),
    ...(exam.lessonContent
      ? { lessonContent: serializeLessonContent(exam.lessonContent, mediaUrlMap) }
      : {}),
    postSubmissionResources: serializedResources,
    ...(Object.keys(richMedia).length > 0 ? { richMedia } : {}),
    openAt: exam.openAt ?? null,
    closeAt: exam.closeAt ?? null,
    hasAttempts: attemptsCount > 0,
    hasAssignments: Boolean(hasAssignments),
    attemptsCount,
    activeAttemptsCount,
    contentRevision: exam.contentRevision ?? 0,
    sections: normalizedSections,
    type: exam.kind ?? "mock",
  };
}

export async function update(
  id: string,
  data: UpdateExamBody,
  userId: string,
  role: string
): Promise<void> {
  const exam = await findOwnedExam(id, userId, role);
  const previousContentSignature = examContentSignature(exam.sections);
  const previousListeningAudioId = extractMediaId(exam.listeningAudioMediaId);

  const kindResult = await validateExamKindChange(exam, data.kind ?? data.type);
  let cachedHasAttempt: boolean | undefined = kindResult.hasAttempt;
  const checkHasAttempt = async (): Promise<boolean> => {
    if (cachedHasAttempt === undefined) {
      cachedHasAttempt = Boolean(await AttemptModel.exists({ examId: exam._id }));
    }
    return cachedHasAttempt;
  };

  const scoring = await resolveExamScoringUpdate(
    exam,
    data,
    kindResult.nextKind,
    kindResult.kindChanged,
    checkHasAttempt
  );

  const mappedSections =
    data.sections !== undefined
      ? mapSections(data.sections, exam.sections)
      : undefined;
  const nextListeningAudioMediaId = resolveListeningAudioMediaId(
    data.listeningAudioMediaId,
    exam.listeningAudioMediaId
  );
  const nextAudioId = extractMediaId(nextListeningAudioMediaId);
  const nextSections = mappedSections ?? exam.sections;

  const nextOpenAt =
    data.openAt !== undefined
      ? data.openAt
        ? new Date(data.openAt)
        : undefined
      : exam.openAt;
  const nextCloseAt =
    data.closeAt !== undefined
      ? data.closeAt
        ? new Date(data.closeAt)
        : undefined
      : exam.closeAt;

  let nextCurriculum =
    data.curriculum !== undefined ? mapCurriculumInput(data.curriculum) : exam.curriculum;
  if (
    mappedSections !== undefined &&
    kindResult.nextKind === "practice" &&
    mappedSections.length === 1 &&
    mappedSections[0].skill !== "writing" &&
    data.curriculum === undefined &&
    nextCurriculum?.part !== undefined
  ) {
    nextCurriculum = {
      ...nextCurriculum,
      part: mappedSections[0].part,
    };
  }

  // Only real content changes (questions/answers/passages/media/order) bump the
  // revision. Metadata edits (title, dates, banner…) must not disturb students
  // who are currently taking the exam.
  const contentChanged =
    (mappedSections !== undefined &&
      examContentSignature(mappedSections) !== previousContentSignature) ||
    nextAudioId !== previousListeningAudioId;

  let validatedSections = nextSections;
  if (contentChanged && exam.status !== "draft") {
    const candidateExam = {
      _id: exam._id,
      kind: kindResult.nextKind,
      scoringMode: scoring.nextScoringMode,
      bandConversion: scoring.nextBandConversion,
      durationMinutes: data.durationMinutes ?? exam.durationMinutes,
      openAt: nextOpenAt,
      closeAt: nextCloseAt,
      curriculum: nextCurriculum,
      sections: nextSections,
    } as IExam;
    validateExamReadyForPublish(candidateExam);
    validatedSections = candidateExam.sections;

    // Live exams with existing attempts can still be edited directly; active
    // candidates receive the new contentRevision while submitted attempts stay
    // frozen by their submission snapshot (`attempt.resultDetails`).
    void checkHasAttempt;
  }

  applyExamMetadataFields(exam, data, {
    kindChanged: kindResult.kindChanged,
    nextKind: kindResult.nextKind,
    nextListeningAudioMediaId,
    scoring,
    nextCurriculum,
    applyCurriculum: data.curriculum !== undefined || mappedSections !== undefined,
    nextOpenAt,
    nextCloseAt,
  });

  if (data.durationMinutes !== undefined) exam.durationMinutes = data.durationMinutes;
  if (mappedSections !== undefined) {
    exam.sections = validatedSections;
  }

  exam.richMediaIds = collectExamReferencedMediaIds(exam).map(
    (mediaId) => new mongoose.Types.ObjectId(mediaId)
  );

  if (contentChanged) {
    exam.contentRevision = (exam.contentRevision ?? 0) + 1;
  }

  await exam.save();

  if (contentChanged) {
    logger.info("exam.content_updated", {
      examId: exam._id.toString(),
      status: exam.status,
      contentRevision: exam.contentRevision,
    });
  }
}

/** Allow editing metadata (title, description, open/close times) on published exams */
export async function updateMetadata(
  id: string,
  data: UpdateExamMetadataBody,
  userId: string,
  role: string
): Promise<void> {
  const exam = await findOwnedExam(id, userId, role);

  const previousListeningAudioId = extractMediaId(exam.listeningAudioMediaId);
  const kindResult = await validateExamKindChange(exam, data.kind ?? data.type);
  let cachedHasAttempt: boolean | undefined = kindResult.hasAttempt;
  const checkHasAttempt = async (): Promise<boolean> => {
    if (cachedHasAttempt === undefined) {
      cachedHasAttempt = Boolean(await AttemptModel.exists({ examId: exam._id }));
    }
    return cachedHasAttempt;
  };

  const nextListeningAudioMediaId = resolveListeningAudioMediaId(
    data.listeningAudioMediaId,
    exam.listeningAudioMediaId
  );
  const nextAudioId = extractMediaId(nextListeningAudioMediaId);
  const audioChanged =
    data.listeningAudioMediaId !== undefined && nextAudioId !== previousListeningAudioId;
  void audioChanged;

  const scoring = await resolveExamScoringUpdate(
    exam,
    data,
    kindResult.nextKind,
    kindResult.kindChanged,
    checkHasAttempt
  );

  applyExamMetadataFields(exam, data, {
    kindChanged: kindResult.kindChanged,
    nextKind: kindResult.nextKind,
    nextListeningAudioMediaId,
    scoring,
  });

  if (audioChanged && exam.status !== "draft") {
    exam.contentRevision = (exam.contentRevision ?? 0) + 1;
  }

  exam.richMediaIds = collectExamReferencedMediaIds(exam).map(
    (mediaId) => new mongoose.Types.ObjectId(mediaId)
  );

  await exam.save();
}

/** Allow updating postSubmissionResources even on published/closed exams */
export async function updateResources(
  id: string,
  data: UpdateExamResourcesBody,
  userId: string,
  role: string
): Promise<IExamPostSubmissionResources | null> {
  const exam = await findOwnedExam(id, userId, role);

  const currentResources = exam.postSubmissionResources ?? {};

  const nextSolutionDocumentMediaId =
    data.solutionDocumentMediaId !== undefined
      ? toSafeObjectId(data.solutionDocumentMediaId)
      : currentResources.solutionDocumentMediaId;

  const nextSolutionNotesDoc =
    data.solutionNotesDoc !== undefined
      ? (data.solutionNotesDoc ?? undefined)
      : currentResources.solutionNotesDoc;

  const updatedResources: IExamPostSubmissionResources = {
    solutionVideoUrl:
      data.solutionVideoUrl !== undefined
        ? (data.solutionVideoUrl ?? undefined)
        : currentResources.solutionVideoUrl,
    solutionDocumentUrl:
      data.solutionDocumentUrl !== undefined
        ? (data.solutionDocumentUrl ?? undefined)
        : currentResources.solutionDocumentUrl,
    ...(nextSolutionDocumentMediaId !== undefined
      ? { solutionDocumentMediaId: nextSolutionDocumentMediaId }
      : {}),
    solutionNotes:
      data.solutionNotes !== undefined
        ? (data.solutionNotes ?? undefined)
        : currentResources.solutionNotes,
    ...(nextSolutionNotesDoc !== undefined
      ? { solutionNotesDoc: nextSolutionNotesDoc }
      : {}),
    vocabularyItems:
      data.vocabularyItems !== undefined
        ? data.vocabularyItems
          ? data.vocabularyItems.map(mapVocabularyItemInput)
          : []
        : currentResources.vocabularyItems,
  };

  exam.postSubmissionResources = updatedResources;
  exam.richMediaIds = collectExamReferencedMediaIds(exam).map(
    (mediaId) => new mongoose.Types.ObjectId(mediaId)
  );
  await exam.save();

  return exam.postSubmissionResources ?? null;
}

/** Allow updating curriculum metadata */
export async function updateCurriculum(
  id: string,
  data: UpdateExamCurriculumBody,
  userId: string,
  role: string
): Promise<IExamCurriculum | null> {
  const exam = await findOwnedExam(id, userId, role);

  exam.curriculum = mapCurriculumInput(data);

  // When a standalone single-section practice exam changes its part in curriculum
  // (e.g., Reading Passage 2), sync the single section's part and default title so
  // authoring and validation stay consistent instead of jumping back to Passage 1.
  if (
    exam.kind === "practice" &&
    Array.isArray(exam.sections) &&
    exam.sections.length === 1 &&
    exam.sections[0].skill !== "writing"
  ) {
    const nextPart = exam.curriculum?.part;
    const maxPart =
      exam.sections[0].skill === "reading" || exam.sections[0].skill === "speaking"
        ? 3
        : 4;
    if (typeof nextPart === "number" && nextPart >= 1 && nextPart <= maxPart) {
      exam.sections[0].part = nextPart;
      const curTitle = (exam.sections[0].title ?? "").trim();
      if (
        !curTitle ||
        /^Reading\s+Passage\s+\d+$/i.test(curTitle) ||
        /^Passage\s+\d+$/i.test(curTitle) ||
        /^Listening\s+Part\s+\d+$/i.test(curTitle) ||
        /^Speaking\s+Part\s+\d+$/i.test(curTitle) ||
        /^Part\s+\d+$/i.test(curTitle)
      ) {
        exam.sections[0].title =
          exam.sections[0].skill === "reading"
            ? `Reading Passage ${nextPart}`
            : exam.sections[0].skill === "speaking"
              ? `Speaking Part ${nextPart}`
              : `Listening Part ${nextPart}`;
      }
    }
  }

  await exam.save();

  return exam.curriculum ?? null;
}

export async function reorderCurriculum(
  items: ReorderCurriculumBody["items"],
  actor: { id: string; role: string }
): Promise<{ updated: number }> {
  const uniqueIds = Array.from(new Set(items.map((item) => item.examId)));
  const objectIds = uniqueIds.map((id) => new mongoose.Types.ObjectId(id));

  const exams = await ExamModel.find({ _id: { $in: objectIds } }).select("_id createdBy");
  if (exams.length !== uniqueIds.length) {
    throw new NotFoundError("Có đề thi không tồn tại.");
  }

  if (actor.role !== "admin") {
    for (const exam of exams) {
      if (exam.createdBy?.toString() !== actor.id) {
        throw new ForbiddenError(
          "FORBIDDEN",
          "Người dùng không đủ quyền thực hiện hành động."
        );
      }
    }
  }

  const bulkOps = items.map((item) => {
    const $set: Record<string, unknown> = {
      "curriculum.orderIndex": item.orderIndex,
    };
    if (item.collectionName !== undefined) {
      $set["curriculum.collectionName"] = item.collectionName;
    }
    return {
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(item.examId) },
        update: { $set },
      },
    };
  });

  const result = await ExamModel.bulkWrite(bulkOps);
  const matched =
    typeof (result as { matchedCount?: unknown } | undefined)?.matchedCount === "number"
      ? (result as { matchedCount: number }).matchedCount
      : items.length;

  return { updated: matched };
}

function examHasExplanations(exam: Pick<IExam, "sections">): boolean {
  for (const section of exam.sections ?? []) {
    for (const group of section.questionGroups ?? []) {
      for (const q of group.questions ?? []) {
        if (hasRichContent(q.explanationDoc, q.explanation)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Update practice lessonContent, practiceFlow, and section audioIntroEndSeconds without bumping contentRevision */
export async function updateLesson(
  examId: string,
  userId: string,
  role: string,
  payload: UpdateExamLessonBody
): Promise<UpdateExamLessonResult> {
  const exam = await findOwnedExam(examId, userId, role);

  if ((exam.kind ?? "mock") === "mock") {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Đề thi thử (mock) không hỗ trợ học liệu luyện tập nhiều bước."
    );
  }

  if (payload.audioIntroBySection !== undefined) {
    const sectionById = new Map(
      (exam.sections ?? []).map((s) => [s._id.toString(), s])
    );
    for (const entry of payload.audioIntroBySection) {
      const targetSection = sectionById.get(entry.sectionId);
      if (!targetSection) {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          `Không tìm thấy phần thi ${entry.sectionId} trong đề thi.`
        );
      }
      targetSection.audioIntroEndSeconds =
        entry.seconds === null ? undefined : entry.seconds;
    }
  }

  if (payload.practiceFlow !== undefined) {
    exam.practiceFlow = mapPracticeFlowInput(
      payload.practiceFlow,
      exam.practiceFlow
    );
  }

  if (payload.lessonContent !== undefined) {
    const listeningSectionIds = new Set(
      (exam.sections ?? [])
        .filter((s) => s.skill === "listening")
        .map((s) => s._id.toString())
    );
    exam.lessonContent = mapLessonContentInput(
      payload.lessonContent,
      exam.lessonContent,
      { listeningSectionIds }
    );
  }

  exam.richMediaIds = collectExamReferencedMediaIds(exam).map(
    (mediaId) => new mongoose.Types.ObjectId(mediaId)
  );

  await exam.save();

  const steps = await resolveLessonSteps(exam, {
    hasExplanations: examHasExplanations(exam),
  });

  const audioIntroBySection = (exam.sections ?? [])
    .filter((s) => typeof s.audioIntroEndSeconds === "number")
    .map((s) => ({
      sectionId: s._id.toString(),
      seconds: s.audioIntroEndSeconds as number,
    }));

  let mediaUrlMap: Map<string, string> | undefined;
  if (exam.lessonContent) {
    const lessonMediaIds = collectExamReferencedMediaIds({
      lessonContent: exam.lessonContent,
    });
    if (lessonMediaIds.length > 0) {
      mediaUrlMap = await presignMediaIds(
        lessonMediaIds,
        examMediaPresignTtl(exam.durationMinutes ?? 60)
      );
    }
  }

  return {
    lessonContent: serializeLessonContent(exam.lessonContent, mediaUrlMap) ?? null,
    practiceFlow: exam.practiceFlow ?? null,
    audioIntroBySection,
    steps,
  };
}
