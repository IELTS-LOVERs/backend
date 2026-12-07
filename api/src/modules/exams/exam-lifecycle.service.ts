import mongoose from "mongoose";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { normalizeBandConversion } from "../../common/utils/band-conversion.js";
import { logger } from "../../common/utils/logger.js";
import { ExamEventModel } from "../anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { normalizeExamSectionNumbering } from "./exam-numbering.js";
import { findOwnedExam } from "./exam.access.js";
import {
  collectExamReferencedMediaIds,
  toStoredBannerUrl,
} from "./exam.mapper.js";
import {
  ExamModel,
  type ExamScoringMode,
  type ExamStatus,
  type IExam,
  type IExamPostSubmissionResources,
  type ISpeakingSupport,
} from "./exam.model.js";
import { validateExamReadyForPublish } from "./exam.publish-validator.js";

export interface RemoveExamOptions {
  /**
   * Admin-only hard delete. Removes attempts (including ones still in
   * progress), writing reviews and anti-cheat events as well. Teachers may
   * never use it.
   */
  force?: boolean;
}

export interface RemoveExamResult {
  id: string;
  deletedAssignments: number;
  deletedAttempts: number;
  /** Attempts that were still in progress when the exam was force deleted. */
  deletedActiveAttempts: number;
  forced: boolean;
}

export async function remove(
  id: string,
  userId: string,
  role: string,
  options: RemoveExamOptions = {}
): Promise<RemoveExamResult> {
  const exam = await findOwnedExam(id, userId, role);
  const force = options.force === true;

  if (force && role !== "admin") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Chỉ quản trị viên mới có thể xoá cứng đề thi."
    );
  }

  if (!force && exam.status === "published") {
    throw new BadRequestError(
      "EXAM_CANNOT_EDIT_PUBLISHED",
      "Đề đã xuất bản không thể xoá trực tiếp. Hãy dùng “Sửa” để chuyển về nháp trước."
    );
  }

  if (!force) {
    const hasAttempt = await AttemptModel.exists({ examId: exam._id });
    if (hasAttempt) {
      throw new BadRequestError(
        "EXAM_HAS_ATTEMPTS",
        "Không thể xoá đề đã có học sinh làm bài."
      );
    }
  }

  let deletedAttempts = 0;
  let deletedActiveAttempts = 0;

  if (force) {
    // Force delete also stops students who are still working on the exam: the
    // admin has explicitly confirmed a hard delete, so leaving the exam behind
    // would keep an orphaned attempt alive forever.
    deletedActiveAttempts = await AttemptModel.countDocuments({
      examId: exam._id,
      status: "in_progress",
    });

    // Delete children before the parent: the repo has no transactions, so a
    // failure halfway leaves the exam in place and the operation can be retried.
    const attemptIds = await AttemptModel.distinct("_id", { examId: exam._id });
    if (attemptIds.length > 0) {
      await WritingReviewModel.deleteMany({ attemptId: { $in: attemptIds } });
      await ExamEventModel.deleteMany({ attemptId: { $in: attemptIds } });
    }
    const attemptResult = await AttemptModel.deleteMany({ examId: exam._id });
    deletedAttempts = attemptResult.deletedCount ?? 0;
  }

  const assignmentResult = await AssignmentModel.deleteMany({ examId: exam._id });
  const deletedAssignments = assignmentResult.deletedCount ?? 0;

  await ExamModel.deleteOne({ _id: exam._id });

  if (force) {
    logger.warn("exam.force_deleted", {
      examId: exam._id.toString(),
      adminId: userId,
      deletedAttempts,
      deletedActiveAttempts,
      deletedAssignments,
    });
  }

  return {
    id: exam._id.toString(),
    deletedAssignments,
    deletedAttempts,
    deletedActiveAttempts,
    forced: force,
  };
}

/**
 * Reopen a closed exam. Reuses the publish validation so an exam can never be
 * reopened in a state that could not have been published. A `closeAt` in the
 * past is cleared, otherwise the exam would be "open" but still blocked.
 */
export async function reopen(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; status: ExamStatus; clearedCloseAt?: boolean }> {
  const exam = await findOwnedExam(id, userId, role);

  if (exam.status !== "closed") {
    throw new BadRequestError(
      "EXAM_NOT_CLOSED",
      "Chỉ có thể mở lại đề thi đang ở trạng thái đã đóng."
    );
  }

  const originalCloseAt = exam.closeAt;
  const hadPastCloseAt = Boolean(
    originalCloseAt && originalCloseAt.getTime() <= Date.now()
  );

  if (hadPastCloseAt) {
    exam.closeAt = undefined;
    await exam.save();
  }

  try {
    const result = await publish(id, userId, role);
    return hadPastCloseAt ? { ...result, clearedCloseAt: true } : result;
  } catch (error) {
    if (hadPastCloseAt) {
      exam.closeAt = originalCloseAt;
      await exam.save();
    }
    throw error;
  }
}

/**
 * Convert a published/closed exam back to draft so its content can be edited
 * again. Exams that already have attempts are rejected: editing them would
 * change the exam students were graded against (the UI offers clone-to-edit).
 */
export async function convertToDraft(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; status: ExamStatus; clearedCloseAt?: boolean }> {
  const exam = await findOwnedExam(id, userId, role);

  if (exam.status === "draft") {
    return { id: exam._id.toString(), status: exam.status };
  }

  const hasAttempt = await AttemptModel.exists({ examId: exam._id });
  if (hasAttempt) {
    throw new BadRequestError(
      "EXAM_HAS_ATTEMPTS",
      "Đề đã có học sinh làm bài. Hãy nhân bản đề để chỉnh sửa."
    );
  }

  // A closed exam normally has a past `closeAt`. Keeping it would silently
  // block students again right after the teacher re-publishes the draft.
  const hadPastCloseAt = Boolean(
    exam.closeAt && exam.closeAt.getTime() <= Date.now()
  );
  if (hadPastCloseAt) exam.closeAt = undefined;

  exam.status = "draft";
  await exam.save();

  return {
    id: exam._id.toString(),
    status: exam.status,
    ...(hadPastCloseAt ? { clearedCloseAt: true } : {}),
  };
}

export async function clone(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; title: string; status: ExamStatus }> {
  const original = await findOwnedExam(id, userId, role);

  const clonedKind = original.kind ?? "mock";
  const clonedScoringMode: ExamScoringMode =
    clonedKind === "practice" ? "raw" : original.scoringMode ?? "band";

  const clonedSections = normalizeExamSectionNumbering(
    (original.sections ?? []).map((section) => ({
      skill: section.skill,
      part: section.part,
      title: section.title,
      instructions: section.instructions,
      instructionsDoc: section.instructionsDoc,
      passageText: section.passageText,
      passageDoc: section.passageDoc,
      transcript: section.transcript,
      ...(typeof section.audioIntroEndSeconds === "number"
        ? { audioIntroEndSeconds: section.audioIntroEndSeconds }
        : {}),
      mediaIds: [...(section.mediaIds ?? [])],
      questionGroups: (section.questionGroups ?? []).map((group) => ({
        groupType: group.groupType,
        instructions: group.instructions,
        instructionsDoc: group.instructionsDoc,
        config: group.config ? { ...group.config } : {},
        questions: (group.questions ?? []).map((q) => {
          const ss = q.speakingSupport;
          const clonedSupport: ISpeakingSupport | undefined = ss
            ? {
                ...(typeof ss.sampleAnswerText === "string"
                  ? { sampleAnswerText: ss.sampleAnswerText }
                  : {}),
                ...(ss.sampleAnswerDoc ? { sampleAnswerDoc: ss.sampleAnswerDoc } : {}),
                ...(ss.sampleAnswerAudioMediaId
                  ? { sampleAnswerAudioMediaId: ss.sampleAnswerAudioMediaId }
                  : {}),
                ...(Array.isArray(ss.sampleSentenceTimings)
                  ? {
                      sampleSentenceTimings: ss.sampleSentenceTimings.map((t) => ({
                        start: t.start,
                        end: t.end,
                      })),
                    }
                  : {}),
                ...(ss.builder
                  ? {
                      builder: {
                        ...(typeof ss.builder.directAnswer === "string"
                          ? { directAnswer: ss.builder.directAnswer }
                          : {}),
                        ...(typeof ss.builder.reason === "string"
                          ? { reason: ss.builder.reason }
                          : {}),
                        ...(typeof ss.builder.example === "string"
                          ? { example: ss.builder.example }
                          : {}),
                        ...(typeof ss.builder.conclusion === "string"
                          ? { conclusion: ss.builder.conclusion }
                          : {}),
                      },
                    }
                  : {}),
                ...(Array.isArray(ss.suggestedVocabulary)
                  ? { suggestedVocabulary: [...ss.suggestedVocabulary] }
                  : {}),
              }
            : undefined;
          const hasSupport = clonedSupport && Object.keys(clonedSupport).length > 0;
          return {
            questionNumber: q.questionNumber,
            prompt: q.prompt,
            promptDoc: q.promptDoc,
            acceptedAnswers: [...(q.acceptedAnswers ?? [])],
            points: q.points,
            explanation: q.explanation,
            ...(q.explanationDoc ? { explanationDoc: q.explanationDoc } : {}),
            mediaIds: [...(q.mediaIds ?? [])],
            ...(hasSupport ? { speakingSupport: clonedSupport } : {}),
          };
        }),
      })),
    })) as IExam["sections"]
  ).sections;

  const clonedResources: IExamPostSubmissionResources | undefined =
    original.postSubmissionResources
      ? {
          solutionVideoUrl: original.postSubmissionResources.solutionVideoUrl,
          solutionDocumentUrl: original.postSubmissionResources.solutionDocumentUrl,
          ...(original.postSubmissionResources.solutionDocumentMediaId
            ? { solutionDocumentMediaId: original.postSubmissionResources.solutionDocumentMediaId }
            : {}),
          solutionNotes: original.postSubmissionResources.solutionNotes,
          ...(original.postSubmissionResources.solutionNotesDoc
            ? { solutionNotesDoc: original.postSubmissionResources.solutionNotesDoc }
            : {}),
          vocabularyItems: original.postSubmissionResources.vocabularyItems?.map((v) => ({
            word: v.word,
            phonetic: v.phonetic,
            ...(v.partOfSpeech ? { partOfSpeech: v.partOfSpeech } : {}),
            meaning: v.meaning,
            ...(v.meaningEn !== undefined ? { meaningEn: v.meaningEn } : {}),
            contextSentence: v.contextSentence,
            ...(v.examples ? { examples: [...v.examples] } : {}),
            ...(v.synonyms ? { synonyms: [...v.synonyms] } : {}),
            ...(v.antonyms ? { antonyms: [...v.antonyms] } : {}),
            ...(v.audioMediaId ? { audioMediaId: v.audioMediaId } : {}),
            ...(v.imageMediaId ? { imageMediaId: v.imageMediaId } : {}),
          })),
        }
      : undefined;

  const richMediaIds = collectExamReferencedMediaIds({
    listeningAudioMediaId: original.listeningAudioMediaId,
    sections: clonedSections,
    postSubmissionResources: clonedResources,
  }).map((mediaId) => new mongoose.Types.ObjectId(mediaId));

  const cloned = await ExamModel.create({
    title: `[Bản sao] ${original.title}`,
    description: original.description,
    bannerUrl: toStoredBannerUrl(original.bannerUrl),
    kind: clonedKind,
    purpose: original.purpose ?? "standard",
    discussionEnabled: original.discussionEnabled ?? true,
    scoringMode: clonedScoringMode,
    bandConversion:
      clonedKind === "mock" && clonedScoringMode === "band"
        ? normalizeBandConversion(original.bandConversion)
        : undefined,
    disableTextSelection: original.disableTextSelection ?? false,
    listeningAudioMediaId: original.listeningAudioMediaId,
    isPremium: original.isPremium ?? false,
    curriculum: original.curriculum,
    postSubmissionResources: clonedResources,
    richMediaIds,
    durationMinutes: original.durationMinutes,
    sections: clonedSections,
    status: "draft",
    openAt: original.openAt,
    closeAt: original.closeAt,
    createdBy: new mongoose.Types.ObjectId(userId),
  });

  return { id: cloned._id.toString(), title: cloned.title, status: cloned.status };
}

export async function publish(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; status: ExamStatus }> {
  const exam = await findOwnedExam(id, userId, role);

  validateExamReadyForPublish(exam);

  exam.status = "published";
  await exam.save();

  return { id: exam._id.toString(), status: exam.status };
}

export async function unpublish(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; status: ExamStatus }> {
  const exam = await findOwnedExam(id, userId, role);

  if (exam.status !== "published") {
    throw new BadRequestError(
      "EXAM_NOT_PUBLISHED",
      "Chỉ có thể hủy xuất bản đề thi đang ở trạng thái published."
    );
  }

  const attemptCount = await AttemptModel.countDocuments({ examId: exam._id });
  if (attemptCount > 0) {
    throw new BadRequestError(
      "EXAM_HAS_ATTEMPTS",
      "Không thể hủy xuất bản đề thi đã có học sinh làm bài."
    );
  }

  exam.status = "draft";
  await exam.save();

  return { id: exam._id.toString(), status: exam.status };
}

export async function close(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; status: ExamStatus }> {
  const exam = await findOwnedExam(id, userId, role);

  exam.status = "closed";
  await exam.save();

  return { id: exam._id.toString(), status: exam.status };
}
