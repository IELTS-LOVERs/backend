import { resolveLessonSteps } from "../lesson/resolve-lesson-steps.js";
import mongoose, { type Types } from "mongoose";
import { env } from "../../config/env.js";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { assertTeacherCanViewAttempt } from "../../common/utils/attempt-access.util.js";
import {
  hasRichContent,
  type LessonStepKey,
} from "../../common/utils/lesson-steps.util.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { assertScoreVisible } from "../../common/utils/score-visibility.util.js";
import { matchAnswer } from "../../common/utils/string-normalizer.js";
import {
  buildCandidateQuestionGroups,
  buildRichMediaRecord,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaIds,
  toCandidateMediaItem,
} from "../attempts/attempt-candidate.builder.js";
import { evaluateQuestionGroupsPerItem } from "../attempts/attempt-grading.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import type { CandidateMediaItem, CandidateQuestionGroup } from "../attempts/attempt.types.js";
import { serializePostSubmissionResources } from "../exams/exam.mapper.js";
import {
  ExamModel,
  type ExamKind,
  type IExam,
  type IExamVocabularyItem,
  type IQuestionGroup,
  type RichDocValue,
} from "../exams/exam.model.js";
import {
  buildCollectionPremiumMap,
  isExamPremiumForPractice,
} from "../practice/exam-tier.js";
import { collectRichDocMediaIds } from "../rich-text/rich-doc.validation.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import {
  LessonProgressModel,
  type ILessonLastCheck,
  type ILessonProgress,
} from "./lesson-progress.model.js";
import type {
  CheckAttemptLessonBody,
  CheckWarmupLessonBody,
  UpdateLessonProgressBody,
} from "./lesson.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface LessonActor {
  id: string;
  role: string;
  accountTier?: "free" | "premium";
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
  teacherMode?: TeacherMode;
}

export interface SerializedLessonCard {
  id: string;
  _id: string;
  word: string;
  phonetic?: string;
  partOfSpeech?: IExamVocabularyItem["partOfSpeech"];
  meaning: string;
  meaningEn?: string;
  contextSentence?: string;
  examples?: string[];
  synonyms?: string[];
  antonyms?: string[];
  audioMediaId?: string;
  imageMediaId?: string;
  audioUrl?: string;
  imageUrl?: string;
}

export interface SerializedLessonProgressDto {
  currentStep: LessonStepKey;
  completedSteps: LessonStepKey[];
  dictation: {
    answers: Record<string, string>;
    lastCheck?: ILessonLastCheck;
  };
  postVocabulary: {
    answers: Record<string, string>;
    lastCheck?: ILessonLastCheck;
    summaryText: string;
    summaryUsedCardIds: string[];
  };
  completedAt: Date | null;
}

function addValidMediaId(target: Set<string>, raw: unknown): void {
  const id = extractMediaId(raw);
  if (id && OBJECT_ID_REGEX.test(id)) {
    target.add(id);
  }
}

function collectQuestionGroupMedia(
  groups: IQuestionGroup[] | undefined,
  allMediaIds: Set<string>,
  richDocIds: Set<string>
): void {
  for (const group of groups ?? []) {
    const configImageId = extractMediaId(group.config?.imageMediaId);
    if (configImageId && OBJECT_ID_REGEX.test(configImageId)) {
      allMediaIds.add(configImageId);
    }
    for (const id of collectRichDocMediaIds(group.instructionsDoc)) {
      allMediaIds.add(id);
      richDocIds.add(id);
    }
    for (const id of collectRichDocMediaIds(group.config?.templateDoc)) {
      allMediaIds.add(id);
      richDocIds.add(id);
    }
    for (const q of group.questions ?? []) {
      for (const m of q.mediaIds ?? []) {
        addValidMediaId(allMediaIds, m);
      }
      for (const id of collectRichDocMediaIds(q.promptDoc)) {
        allMediaIds.add(id);
        richDocIds.add(id);
      }
    }
  }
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

function attemptHasExplanations(attempt: IAttempt, exam: IExam): boolean {
  if (attempt.resultDetails && attempt.resultDetails.length > 0) {
    return attempt.resultDetails.some((d) =>
      hasRichContent(d.explanationDoc, d.explanation)
    );
  }
  return examHasExplanations(exam);
}

function serializeCards(
  cards: IExamVocabularyItem[] | undefined,
  urlMap?: Map<string, string>
): SerializedLessonCard[] {
  return (cards ?? []).map((card) => {
    const id = card._id?.toString() ?? "";
    const audioId = extractMediaId(card.audioMediaId);
    const imageId = extractMediaId(card.imageMediaId);
    const audioUrl = audioId ? urlMap?.get(audioId) : undefined;
    const imageUrl = imageId ? urlMap?.get(imageId) : undefined;

    return {
      id,
      _id: id,
      word: card.word,
      ...(card.phonetic ? { phonetic: card.phonetic } : {}),
      ...(card.partOfSpeech ? { partOfSpeech: card.partOfSpeech } : {}),
      meaning: card.meaning,
      ...(card.meaningEn ? { meaningEn: card.meaningEn } : {}),
      ...(card.contextSentence ? { contextSentence: card.contextSentence } : {}),
      ...(card.examples && card.examples.length > 0 ? { examples: card.examples } : {}),
      ...(card.synonyms && card.synonyms.length > 0 ? { synonyms: card.synonyms } : {}),
      ...(card.antonyms && card.antonyms.length > 0 ? { antonyms: card.antonyms } : {}),
      ...(audioId ? { audioMediaId: audioId } : {}),
      ...(imageId ? { imageMediaId: imageId } : {}),
      ...(audioUrl ? { audioUrl } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    };
  });
}

function toStringRecord(
  value: Map<string, string> | Record<string, string> | undefined | null
): Record<string, string> {
  if (!value) return {};
  if (value instanceof Map) {
    return Object.fromEntries(value.entries());
  }
  if (typeof value === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }
  return {};
}

function serializeProgress(
  doc: Partial<ILessonProgress> | null | undefined,
  fallbackStep: LessonStepKey
): SerializedLessonProgressDto {
  return {
    currentStep: doc?.currentStep ?? fallbackStep,
    completedSteps: Array.isArray(doc?.completedSteps) ? [...doc.completedSteps] : [],
    dictation: {
      answers: toStringRecord(doc?.dictation?.answers),
      ...(doc?.dictation?.lastCheck ? { lastCheck: doc.dictation.lastCheck } : {}),
    },
    postVocabulary: {
      answers: toStringRecord(doc?.postVocabulary?.answers),
      ...(doc?.postVocabulary?.lastCheck ? { lastCheck: doc.postVocabulary.lastCheck } : {}),
      summaryText: doc?.postVocabulary?.summaryText ?? "",
      summaryUsedCardIds: (doc?.postVocabulary?.summaryUsedCardIds ?? []).map((id) =>
        id.toString()
      ),
    },
    completedAt: doc?.completedAt ?? null,
  };
}

async function loadPublishedPracticeExamForStudent(
  examId: string,
  user: LessonActor
): Promise<IExam> {
  if (!OBJECT_ID_REGEX.test(String(examId).trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
  }

  const exam = await ExamModel.findById(examId);
  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Đề thi chưa được xuất bản.");
  }

  if ((exam.kind ?? "mock") !== "practice") {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Chỉ đề luyện tập mới có bài học nhiều bước."
    );
  }

  if (exam.openAt && Date.now() < new Date(exam.openAt).getTime()) {
    throw new BadRequestError("EXAM_NOT_OPENED", "Đề thi chưa đến thời gian mở.");
  }

  if (exam.closeAt && Date.now() > new Date(exam.closeAt).getTime()) {
    throw new BadRequestError("EXAM_CLOSED", "Đề thi đã kết thúc thời gian làm bài.");
  }

  if (env.ENABLE_PREMIUM_TIERS) {
    let examIsPremium = Boolean(exam.isPremium);
    if (!examIsPremium && exam.curriculum?.collectionName) {
      const colMap = await buildCollectionPremiumMap([exam.curriculum.collectionName]);
      examIsPremium = isExamPremiumForPractice(exam, colMap);
    }

    if (examIsPremium) {
      let resolvedRole: string | undefined = user.role;
      let resolvedTier: "free" | "premium" | undefined = user.accountTier;
      let resolvedProExpiresAt: Date | null | undefined = user.proExpiresAt;
      let resolvedProTrialEndsAt: Date | null | undefined = user.proTrialEndsAt;
      if (!resolvedRole || !resolvedTier) {
        const userDoc = await UserModel.findById(user.id)
          .select("role accountTier proExpiresAt proTrialEndsAt")
          .lean();
        resolvedRole = resolvedRole ?? userDoc?.role;
        resolvedTier = resolvedTier ?? userDoc?.accountTier ?? "free";
        resolvedProExpiresAt = resolvedProExpiresAt ?? userDoc?.proExpiresAt ?? null;
        resolvedProTrialEndsAt = resolvedProTrialEndsAt ?? userDoc?.proTrialEndsAt ?? null;
      }

      if (
        !hasProAccess({
          role: resolvedRole,
          accountTier: resolvedTier,
          proExpiresAt: resolvedProExpiresAt,
          proTrialEndsAt: resolvedProTrialEndsAt,
        })
      ) {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Chế độ hoặc bộ đề này chỉ dành cho tài khoản Premium. Vui lòng liên hệ giáo viên để nâng cấp."
        );
      }
    }
  }

  return exam;
}

export async function getPreLesson(examId: string, user: LessonActor) {
  const exam = await loadPublishedPracticeExamForStudent(examId, user);
  const isPro = hasProAccess(user);
  const steps = await resolveLessonSteps(exam, {
    hasExplanations: examHasExplanations(exam),
    isProUser: isPro,
  });

  if (!steps.includes("pre_vocabulary")) {
    return {
      steps,
      practiceFlow: exam.practiceFlow ?? { swapStep3And4: false },
      preVocabulary: null,
      preVocabularyLocked: !isPro,
    };
  }

  const pre = exam.lessonContent?.preVocabulary;
  const allMediaIds = new Set<string>();
  const richDocIds = new Set<string>();

  if (pre) {
    addValidMediaId(allMediaIds, pre.introImageMediaId);
    for (const id of collectRichDocMediaIds(pre.introDoc)) {
      allMediaIds.add(id);
      richDocIds.add(id);
    }
    for (const card of pre.cards ?? []) {
      addValidMediaId(allMediaIds, card.audioMediaId);
      addValidMediaId(allMediaIds, card.imageMediaId);
    }
    collectQuestionGroupMedia(pre.warmupGroups, allMediaIds, richDocIds);
  }

  const urlMap = await presignMediaIds(
    [...allMediaIds],
    examMediaPresignTtl(exam.durationMinutes ?? 60)
  );
  const richMedia = buildRichMediaRecord(richDocIds, urlMap);
  const introImgId = extractMediaId(pre?.introImageMediaId);
  const introImageUrl = introImgId ? (urlMap.get(introImgId) ?? null) : null;

  const warmupGroups: CandidateQuestionGroup[] = buildCandidateQuestionGroups(
    pre?.warmupGroups ?? [],
    urlMap,
    false
  );

  return {
    steps,
    practiceFlow: exam.practiceFlow ?? { swapStep3And4: false },
    preVocabulary: {
      introDoc: (pre?.introDoc ?? null) as RichDocValue | null,
      introText: pre?.introText ?? null,
      introImageUrl,
      richMedia,
      cards: serializeCards(pre?.cards, urlMap),
      warmupGroups,
    },
  };
}

export async function checkWarmupLesson(
  examId: string,
  user: LessonActor,
  body: CheckWarmupLessonBody
) {
  const exam = await loadPublishedPracticeExamForStudent(examId, user);
  const isPro = hasProAccess(user);
  const steps = await resolveLessonSteps(exam, {
    hasExplanations: examHasExplanations(exam),
    isProUser: isPro,
  });
  if (!steps.includes("pre_vocabulary")) {
    if (!isPro) {
      throw new ForbiddenError(
        "PREMIUM_REQUIRED",
        "Bước học từ vựng trước khi làm bài chỉ dành cho tài khoản Premium."
      );
    }
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Đề luyện tập này không có bài tập khởi động từ vựng."
    );
  }
  const warmupGroups = exam.lessonContent?.preVocabulary?.warmupGroups ?? [];
  const answerMap: Record<string, string> = {};
  for (const item of body.answers) {
    answerMap[item.questionId] = item.value;
  }

  return evaluateQuestionGroupsPerItem(warmupGroups, answerMap);
}

async function loadAttemptForLessonAccess(
  attemptId: string,
  user: LessonActor,
  options?: { requireOwnerStudent?: boolean }
): Promise<{ attempt: IAttempt; exam: IExam }> {
  const loadedAttempt = await AttemptModel.findById(attemptId).populate([
    { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
  ]);

  if (!loadedAttempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  const studentOwnerId =
    (loadedAttempt.studentId as unknown as { _id?: Types.ObjectId | string })?._id?.toString() ??
    loadedAttempt.studentId?.toString();

  if (user.role === "student") {
    if (studentOwnerId !== user.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }
  } else if (options?.requireOwnerStudent) {
    throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
  } else {
    const examIdRef =
      (loadedAttempt.examId as unknown as { _id?: Types.ObjectId })?._id ??
      loadedAttempt.examId;
    let examOwnership = loadedAttempt.examId as unknown as { createdBy?: unknown } | null;
    const assignmentDoc = loadedAttempt.assignmentId as unknown as {
      teacherId?: unknown;
    } | null;
    const ownsAssignment = Boolean(
      assignmentDoc?.teacherId && String(assignmentDoc.teacherId) === user.id
    );

    if (
      !ownsAssignment &&
      user.role === "teacher" &&
      user.teacherMode !== "grader" &&
      !examOwnership?.createdBy
    ) {
      const examDoc = await ExamModel.findById(examIdRef).select("createdBy").lean();
      if (examDoc) {
        examOwnership = examDoc as unknown as { createdBy?: unknown };
      }
    }

    await assertTeacherCanViewAttempt(
      {
        _id: loadedAttempt._id,
        studentId: loadedAttempt.studentId,
        examId: examOwnership,
        assignmentId: loadedAttempt.assignmentId,
      },
      user.id,
      user.role,
      user.teacherMode
    );
  }

  if (loadedAttempt.status !== "submitted" && loadedAttempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  assertScoreVisible(loadedAttempt, user);

  const examIdRef =
    (loadedAttempt.examId as unknown as { _id?: Types.ObjectId })?._id ??
    loadedAttempt.examId;
  const exam = await loadPopulatedExam(examIdRef);

  return { attempt: loadedAttempt, exam };
}

export async function getAttemptLesson(attemptId: string, user: LessonActor) {
  const { attempt, exam } = await loadAttemptForLessonAccess(attemptId, user);
  const isPro = Boolean(attempt.assignmentId) || hasProAccess(user);
  const steps = await resolveLessonSteps(exam, {
    hasExplanations: attemptHasExplanations(attempt, exam),
    isProUser: isPro,
  });

  const examKind = (attempt.examKind ?? exam.kind ?? "mock") as ExamKind;
  const resourcesLocked = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      user.role === "student" &&
      examKind === "practice" &&
      !attempt.assignmentId &&
      attempt.practiceMode === "free" &&
      !hasProAccess(user)
  );

  const allMediaIds = new Set<string>();
  const richDocIds = new Set<string>();

  addValidMediaId(allMediaIds, exam.listeningAudioMediaId);
  for (const section of exam.sections ?? []) {
    if (section.skill === "listening") {
      for (const m of section.mediaIds ?? []) {
        addValidMediaId(allMediaIds, m);
      }
    }
  }

  const pre = exam.lessonContent?.preVocabulary;
  if (pre && steps.includes("pre_vocabulary")) {
    addValidMediaId(allMediaIds, pre.introImageMediaId);
    for (const id of collectRichDocMediaIds(pre.introDoc)) {
      allMediaIds.add(id);
      richDocIds.add(id);
    }
    for (const card of pre.cards ?? []) {
      addValidMediaId(allMediaIds, card.audioMediaId);
      addValidMediaId(allMediaIds, card.imageMediaId);
    }
  }

  const post = exam.lessonContent?.postVocabulary;
  if (post && steps.includes("post_vocabulary")) {
    for (const item of post.imageMatching?.items ?? []) {
      addValidMediaId(allMediaIds, item.imageMediaId);
    }
    if (post.miniReading) {
      for (const id of collectRichDocMediaIds(post.miniReading.passageDoc)) {
        allMediaIds.add(id);
        richDocIds.add(id);
      }
      collectQuestionGroupMedia(post.miniReading.questionGroups, allMediaIds, richDocIds);
    }
    collectQuestionGroupMedia(post.exerciseGroups, allMediaIds, richDocIds);
    if (post.summaryWriting?.promptDoc) {
      for (const id of collectRichDocMediaIds(post.summaryWriting.promptDoc)) {
        allMediaIds.add(id);
        richDocIds.add(id);
      }
    }
  }

  for (const detail of attempt.resultDetails?.length
    ? attempt.resultDetails
    : (exam.sections ?? []).flatMap((section) => section.questionGroups.flatMap((group) => group.questions))) {
    for (const id of collectRichDocMediaIds(detail.explanationDoc)) {
      richDocIds.add(id);
      allMediaIds.add(id);
    }
  }

  const resRaw =
    steps.includes("resources") && !resourcesLocked
      ? exam.postSubmissionResources
      : null;
  if (resRaw) {
    addValidMediaId(allMediaIds, resRaw.solutionDocumentMediaId);
    for (const id of collectRichDocMediaIds(resRaw.solutionNotesDoc)) {
      allMediaIds.add(id);
      richDocIds.add(id);
    }
    for (const item of resRaw.vocabularyItems ?? []) {
      addValidMediaId(allMediaIds, item.audioMediaId);
      addValidMediaId(allMediaIds, item.imageMediaId);
    }
  }

  const urlMap = await presignMediaIds(
    [...allMediaIds],
    examMediaPresignTtl(exam.durationMinutes ?? 60)
  );
  const richMedia = buildRichMediaRecord(richDocIds, urlMap);

  let audio: {
    kind: "shared" | "section";
    url: string;
    introEndSeconds: number | null;
    tracks?: Array<{
      sectionId: string;
      part: number;
      title: string;
      url: string;
      introEndSeconds: number | null;
    }>;
  } | null = null;

  if (exam.listeningAudioMediaId) {
    const shared = toCandidateMediaItem(exam.listeningAudioMediaId, urlMap);
    if (shared) {
      audio = {
        kind: "shared",
        url: shared.url,
        introEndSeconds: exam.practiceFlow?.listeningIntroEndSeconds ?? null,
      };
    }
  } else {
    const tracks = (exam.sections ?? [])
      .filter((s) => s.skill === "listening")
      .flatMap((s) => {
        const items = (s.mediaIds ?? [])
          .map((m) => toCandidateMediaItem(m, urlMap))
          .filter((m): m is CandidateMediaItem => m?.type === "audio");
        return items.map((m) => ({
          sectionId: s._id?.toString() ?? "",
          part: s.part,
          title: s.title ?? "",
          url: m.url,
          introEndSeconds:
            typeof s.audioIntroEndSeconds === "number" ? s.audioIntroEndSeconds : null,
        }));
      });
    if (tracks.length > 0) {
      audio = {
        kind: "section",
        url: tracks[0].url,
        introEndSeconds: tracks[0].introEndSeconds,
        tracks,
      };
    }
  }

  const dictation =
    steps.includes("dictation") && exam.lessonContent?.dictation?.segments?.length
      ? {
          segments: [...exam.lessonContent.dictation.segments]
            .sort((a, b) => a.order - b.order)
            .map((seg) => ({
              id: seg._id?.toString() ?? "",
              sectionId: seg.sectionId.toString(),
              order: seg.order,
              speaker: seg.speaker ?? null,
              startSec: seg.startSec,
              endSec: seg.endSec,
              clozeText: seg.clozeText,
              blankKeys: (seg.blanks ?? []).map((b) => b.key),
            })),
        }
      : null;

  let postVocabulary: {
    cards: SerializedLessonCard[];
    imageMatching: {
      showWordBank: boolean;
      wordBank?: string[];
      items: Array<{
        id: string;
        cardId: string | null;
        imageMediaId: string;
        imageUrl: string | null;
      }>;
    } | null;
    miniReading: {
      passageDoc: RichDocValue | null;
      passageText: string | null;
      questionGroups: CandidateQuestionGroup[];
    } | null;
    exerciseGroups: CandidateQuestionGroup[] | null;
    summaryWriting: {
      promptDoc: RichDocValue | null;
      promptText: string;
      minWords: number;
      maxWords: number;
      outlineHints: string[];
      targetCardIds: string[];
    } | null;
  } | null = null;

  if (steps.includes("post_vocabulary") && post) {
    const cards = serializeCards(pre?.cards, urlMap);
    const wordBank = post.imageMatching?.showWordBank
      ? Array.from(
          new Set(
            (post.imageMatching.items ?? [])
              .map((it) => it.acceptedAnswers?.[0]?.trim())
              .filter((w): w is string => Boolean(w))
          )
        ).sort((a, b) => a.localeCompare(b))
      : undefined;

    postVocabulary = {
      cards,
      imageMatching: post.imageMatching
        ? {
            showWordBank: post.imageMatching.showWordBank,
            ...(wordBank ? { wordBank } : {}),
            items: (post.imageMatching.items ?? []).map((item) => {
              const imgId = extractMediaId(item.imageMediaId);
              return {
                id: item._id?.toString() ?? "",
                cardId: item.cardId ? item.cardId.toString() : null,
                imageMediaId: imgId,
                imageUrl: imgId ? (urlMap.get(imgId) ?? null) : null,
              };
            }),
          }
        : null,
      miniReading: post.miniReading
        ? {
            passageDoc: (post.miniReading.passageDoc ?? null) as RichDocValue | null,
            passageText: post.miniReading.passageText ?? null,
            questionGroups: buildCandidateQuestionGroups(
              post.miniReading.questionGroups ?? [],
              urlMap,
              false
            ),
          }
        : null,
      exerciseGroups: post.exerciseGroups
        ? buildCandidateQuestionGroups(post.exerciseGroups, urlMap, false)
        : null,
      summaryWriting: post.summaryWriting
        ? {
            promptDoc: (post.summaryWriting.promptDoc ?? null) as RichDocValue | null,
            promptText: post.summaryWriting.promptText ?? "",
            minWords: post.summaryWriting.minWords ?? 100,
            maxWords: post.summaryWriting.maxWords ?? 120,
            outlineHints: [...(post.summaryWriting.outlineHints ?? [])],
            targetCardIds: (post.summaryWriting.targetCardIds ?? []).map((id) =>
              id.toString()
            ),
          }
        : null,
    };
  }

  const resources = resRaw
    ? (serializePostSubmissionResources(resRaw, urlMap) ?? null)
    : null;

  const progressDoc = await LessonProgressModel.findOne({
    attemptId: attempt._id,
  }).lean();
  const postSteps = steps.filter(
    (step) => step !== "pre_vocabulary" && step !== "attempt"
  );
  const fallbackStep: LessonStepKey = postSteps[0] ?? "attempt";
  const progress = serializeProgress(progressDoc, fallbackStep);
  const currentStep = steps.includes(progress.currentStep)
    ? progress.currentStep
    : fallbackStep;

  return {
    steps,
    currentStep,
    progress: {
      ...progress,
      currentStep,
    },
    resourcesLocked,
    audio,
    dictation,
    postVocabulary,
    resources,
    richMedia,
  };
}

async function normalizeStudentLessonActor(
  student: string | LessonActor
): Promise<LessonActor> {
  if (typeof student !== "string") {
    return student;
  }
  if (
    env.ENABLE_PREMIUM_TIERS &&
    (mongoose.connection.readyState === 1 ||
      Boolean((UserModel.findById as { mock?: unknown })?.mock))
  ) {
    const userDoc = await UserModel.findById(student)
      .select("role accountTier proExpiresAt proTrialEndsAt")
      .lean();
    if (userDoc) {
      return {
        id: student,
        role: userDoc.role ?? "student",
        accountTier: userDoc.accountTier ?? "free",
        proExpiresAt: userDoc.proExpiresAt ?? null,
        proTrialEndsAt: userDoc.proTrialEndsAt ?? null,
      };
    }
  }
  return { id: student, role: "student" };
}

export async function updateAttemptLessonProgress(
  attemptId: string,
  student: string | LessonActor,
  body: UpdateLessonProgressBody
) {
  const actor = await normalizeStudentLessonActor(student);
  const { attempt, exam } = await loadAttemptForLessonAccess(
    attemptId,
    actor,
    { requireOwnerStudent: true }
  );

  const steps = await resolveLessonSteps(exam, {
    hasExplanations: attemptHasExplanations(attempt, exam),
    isProUser: Boolean(attempt.assignmentId) || hasProAccess(actor),
  });

  if (body.currentStep && !steps.includes(body.currentStep)) {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Bước học này không khả dụng cho đề thi."
    );
  }
  if (body.completedStep && !steps.includes(body.completedStep)) {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Bước học này không khả dụng cho đề thi."
    );
  }

  const existing = await LessonProgressModel.findOne({
    attemptId: attempt._id,
  }).lean();

  const postSteps = steps.filter(
    (step) => step !== "pre_vocabulary" && step !== "attempt"
  );
  const fallbackStep: LessonStepKey = postSteps[0] ?? "attempt";

  const nextCurrentStep = body.currentStep ?? existing?.currentStep ?? fallbackStep;

  const completedSet = new Set<LessonStepKey>(
    Array.isArray(existing?.completedSteps) ? existing.completedSteps : []
  );
  if (body.completedStep) {
    completedSet.add(body.completedStep);
  }
  const nextCompletedSteps = Array.from(completedSet);

  const nextDictationAnswers = {
    ...toStringRecord(existing?.dictation?.answers),
    ...(body.dictationAnswers ?? {}),
  };
  const nextPostAnswers = {
    ...toStringRecord(existing?.postVocabulary?.answers),
    ...(body.postVocabularyAnswers ?? {}),
  };

  const nextSummaryText =
    body.summaryText !== undefined
      ? body.summaryText
      : existing?.postVocabulary?.summaryText;

  let nextSummaryUsedCardIds = existing?.postVocabulary?.summaryUsedCardIds;
  if (body.summaryUsedCardIds !== undefined) {
    const allowedTargetIds = new Set(
      (exam.lessonContent?.postVocabulary?.summaryWriting?.targetCardIds ?? []).map(
        (id) => id.toString()
      )
    );
    const deduped = new Set<string>();
    const filtered: Types.ObjectId[] = [];
    for (const rawId of body.summaryUsedCardIds) {
      if (allowedTargetIds.has(rawId) && !deduped.has(rawId)) {
        deduped.add(rawId);
        filtered.push(new mongoose.Types.ObjectId(rawId));
      }
    }
    nextSummaryUsedCardIds = filtered;
  }

  const requiredPostSteps = steps.filter(
    (s) => s !== "pre_vocabulary" && s !== "attempt"
  );
  const allCompleted =
    requiredPostSteps.length > 0 &&
    requiredPostSteps.every((s) => completedSet.has(s));
  const nextCompletedAt = allCompleted
    ? (existing?.completedAt ?? new Date())
    : existing?.completedAt;

  const updated = await LessonProgressModel.findOneAndUpdate(
    { attemptId: attempt._id },
    {
      $set: {
        attemptId: attempt._id,
        studentId: attempt.studentId,
        examId: exam._id,
        currentStep: nextCurrentStep,
        completedSteps: nextCompletedSteps,
        dictation: {
          answers: nextDictationAnswers,
          ...(existing?.dictation?.lastCheck
            ? { lastCheck: existing.dictation.lastCheck }
            : {}),
        },
        postVocabulary: {
          answers: nextPostAnswers,
          ...(existing?.postVocabulary?.lastCheck
            ? { lastCheck: existing.postVocabulary.lastCheck }
            : {}),
          ...(nextSummaryText !== undefined ? { summaryText: nextSummaryText } : {}),
          ...(nextSummaryUsedCardIds !== undefined
            ? { summaryUsedCardIds: nextSummaryUsedCardIds }
            : {}),
        },
        ...(nextCompletedAt ? { completedAt: nextCompletedAt } : {}),
      },
    },
    { upsert: true, returnDocument: "after" }
  ).lean();

  return {
    progress: serializeProgress(updated, nextCurrentStep),
  };
}

export async function checkAttemptLesson(
  attemptId: string,
  student: string | LessonActor,
  body: CheckAttemptLessonBody
) {
  const actor = await normalizeStudentLessonActor(student);
  const { attempt, exam } = await loadAttemptForLessonAccess(
    attemptId,
    actor,
    { requireOwnerStudent: true }
  );

  const steps = await resolveLessonSteps(exam, {
    hasExplanations: attemptHasExplanations(attempt, exam),
    isProUser: Boolean(attempt.assignmentId) || hasProAccess(actor),
  });

  if (!steps.includes(body.step)) {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Bước học này không khả dụng cho đề thi."
    );
  }

  const existing = await LessonProgressModel.findOne({
    attemptId: attempt._id,
  }).lean();
  const checkedAt = new Date();

  if (body.step === "dictation") {
    const segments = [...(exam.lessonContent?.dictation?.segments ?? [])].sort(
      (a, b) => a.order - b.order
    );
    const results: Array<{
      key: string;
      isCorrect: boolean;
      acceptedAnswers: string[];
    }> = [];
    let correct = 0;

    for (const segment of segments) {
      const segId = segment._id?.toString() ?? "";
      for (const blank of segment.blanks ?? []) {
        const key = `${segId}:${blank.key}`;
        const studentAnswer = body.answers[key] ?? "";
        const acceptedAnswers = [...(blank.acceptedAnswers ?? [])];
        const isCorrect = matchAnswer(studentAnswer, acceptedAnswers);
        if (isCorrect) correct += 1;
        results.push({ key, isCorrect, acceptedAnswers });
      }
    }

    const total = results.length;
    const mergedAnswers = {
      ...toStringRecord(existing?.dictation?.answers),
      ...body.answers,
    };

    await LessonProgressModel.findOneAndUpdate(
      { attemptId: attempt._id },
      {
        $set: {
          attemptId: attempt._id,
          studentId: attempt.studentId,
          examId: exam._id,
          currentStep: existing?.currentStep ?? "dictation",
          completedSteps: existing?.completedSteps ?? [],
          "dictation.answers": mergedAnswers,
          "dictation.lastCheck": { correct, total, checkedAt },
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();

    return { results, correct, total };
  }

  // body.step === "post_vocabulary"
  const post = exam.lessonContent?.postVocabulary;
  const results: Array<{
    key: string;
    isCorrect: boolean;
    acceptedAnswers: string[];
  }> = [];
  let correct = 0;

  for (const item of post?.imageMatching?.items ?? []) {
    const itemId = item._id?.toString() ?? "";
    const key = `img:${itemId}`;
    const studentAnswer = body.answers[key] ?? body.answers[itemId] ?? "";
    const acceptedAnswers = [...(item.acceptedAnswers ?? [])];
    const isCorrect = matchAnswer(studentAnswer, acceptedAnswers);
    if (isCorrect) correct += 1;
    results.push({ key, isCorrect, acceptedAnswers });
  }

  const groups: IQuestionGroup[] = [
    ...(post?.miniReading?.questionGroups ?? []),
    ...(post?.exerciseGroups ?? []),
  ];
  const groupEval = evaluateQuestionGroupsPerItem(groups, body.answers);
  for (const r of groupEval.results) {
    if (r.isCorrect) correct += 1;
    results.push({
      key: `q:${r.questionId}`,
      isCorrect: r.isCorrect,
      acceptedAnswers: r.acceptedAnswers,
    });
  }

  const total = results.length;
  const mergedPostAnswers = {
    ...toStringRecord(existing?.postVocabulary?.answers),
    ...body.answers,
  };

  await LessonProgressModel.findOneAndUpdate(
    { attemptId: attempt._id },
    {
      $set: {
        attemptId: attempt._id,
        studentId: attempt.studentId,
        examId: exam._id,
        currentStep: existing?.currentStep ?? "post_vocabulary",
        completedSteps: existing?.completedSteps ?? [],
        "postVocabulary.answers": mergedPostAnswers,
        "postVocabulary.lastCheck": { correct, total, checkedAt },
      },
    },
    { upsert: true, returnDocument: "after" }
  ).lean();

  return { results, correct, total };
}
