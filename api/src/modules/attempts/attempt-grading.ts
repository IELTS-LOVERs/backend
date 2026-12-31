import mongoose, { type Types } from "mongoose";
import { isOpenEndedSkill } from "../../common/utils/exam-points.util.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import {
  collectMultiSelectKeys,
  gradeMultiSelectAnswer,
} from "../../common/utils/multi-select.js";
import { matchAnswer } from "../../common/utils/string-normalizer.js";
import { normalizeExamSectionNumbering } from "../exams/exam-numbering.js";
import type { IQuestionGroup } from "../exams/exam.model.js";
import { getGroupConfigImageId } from "./attempt-candidate.builder.js";
import type {
  IAttemptAnswer,
  IAttemptResultDetail,
  IAttemptScores,
} from "./attempt.model.js";
import type {
  BuiltResultSnapshot,
  ExamQuestionBuckets,
  GradableGroupQuestion,
  GradeBreakdown,
  RawExamObject,
} from "./attempt.types.js";

export function collectExamQuestionBuckets(examObj: RawExamObject): ExamQuestionBuckets {
  const listeningGrouped: GradableGroupQuestion[] = [];
  const readingGrouped: GradableGroupQuestion[] = [];
  let hasListening = false;
  let hasReading = false;
  let hasWriting = false;
  let hasSpeaking = false;

  for (const section of examObj.sections ?? []) {
    if (section.skill === "listening") hasListening = true;
    else if (section.skill === "reading") hasReading = true;
    else if (section.skill === "writing") hasWriting = true;
    else if (section.skill === "speaking") hasSpeaking = true;

    for (const group of section.questionGroups ?? []) {
      const groupId = group._id ? group._id.toString() : undefined;
      for (const q of group.questions ?? []) {
        const gradable: GradableGroupQuestion = {
          _id: q._id,
          questionNumber: q.questionNumber,
          acceptedAnswers: q.acceptedAnswers ?? [],
          points: q.points ?? 1,
          groupConfig: group.config ?? {},
          groupType: group.groupType,
          groupId,
        };
        if (section.skill === "listening") listeningGrouped.push(gradable);
        else if (section.skill === "reading") readingGrouped.push(gradable);
      }
    }
  }

  return { hasListening, hasReading, hasWriting, hasSpeaking, listeningGrouped, readingGrouped };
}

/** Group types where a configured word limit actually applies to the answer. */
export const WORD_LIMIT_GROUP_TYPES = new Set<string>([
  "sentence_completion",
  "note_completion",
  "table_completion",
  "summary_completion",
  "summary_completion_options",
  "form_completion",
  "flow_chart_completion",
  "short_answer",
]);

/** FIX-11: only completion/short-answer groups enforce `config.maxWords`. */
export function shouldEnforceWordLimit(groupType: string): boolean {
  return WORD_LIMIT_GROUP_TYPES.has(groupType);
}

const NUMBER_TOKEN_RE =
  /^(?:\d+(?:[.,:/-]\d+)*)(?:st|nd|rd|th|am|pm|a\.m\.|p\.m\.|km|cm|mm|kg|mg|ml|gb|mb|tb|hz|khz|mhz|m|g|l|°c|°f)?$/i;

/**
 * Returns true if a whitespace-delimited token represents a number
 * (e.g. `48`, `1,000`, `3.5`, `21st`, `$15`, `£45.50`, `20%`, `10:30`, `10am`, `5km`).
 */
export function isNumberToken(token: string): boolean {
  const cleaned = token.replace(/^[£$€¥₫(]+|[),.;:!?%]+$/g, "");
  if (!cleaned) return false;
  return NUMBER_TOKEN_RE.test(cleaned);
}

/**
 * Check word count for completion-type answers.
 *
 * Follows IELTS "NO MORE THAN N WORDS AND/OR A NUMBER" rules:
 * - When `config.allowNumbers !== false` (the default in Exam Builder),
 *   a number token does not count against `maxWords` (up to `maxWords` non-number
 *   words and at most `maxWords + 1` total tokens, e.g. `"48 North Avenue"`
 *   with `maxWords: 2` is 2 words + 1 number → valid).
 * - When `config.allowNumbers === false`, every token counts toward `maxWords`.
 */
export function checkWordLimit(answer: string, config: Record<string, unknown>): boolean {
  const maxWords = config.maxWords as number | undefined;
  if (!maxWords) return true;
  const tokens = answer.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= maxWords) return true;

  const allowNumbers = config.allowNumbers !== false;
  if (!allowNumbers) {
    return false;
  }

  let wordCount = 0;
  for (const token of tokens) {
    if (!isNumberToken(token)) {
      wordCount += 1;
    }
  }

  return wordCount <= maxWords && tokens.length <= maxWords + 1;
}

/** Grade questions and return raw points + correct/wrong/blank counts. */
export function gradeGroupedQuestionsDetailed(
  answers: Pick<IAttemptAnswer, "questionId" | "value">[],
  questions: GradableGroupQuestion[]
): GradeBreakdown {
  const answerByQuestionId = new Map(
    answers.map((answer) => [answer.questionId.toString(), answer.value])
  );

  const multiSelectGroups = new Map<string, GradableGroupQuestion[]>();
  for (const question of questions) {
    if (question.groupType !== "multiple_choice_multiple" || !question.groupId) {
      continue;
    }
    const list = multiSelectGroups.get(question.groupId) ?? [];
    list.push(question);
    multiSelectGroups.set(question.groupId, list);
  }
  const multiSelectKeys = new Map<string, Set<string>>();
  const multiSelectSeen = new Map<string, Set<string>>();

  let rawScore = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;

  for (const question of questions) {
    const value = answerByQuestionId.get(question._id.toString());

    if (value === undefined || value.trim() === "") {
      blankCount += 1;
      continue;
    }

    if (
      shouldEnforceWordLimit(question.groupType) &&
      !checkWordLimit(value, question.groupConfig)
    ) {
      wrongCount += 1;
      continue;
    }

    const groupId = question.groupId;
    const isMultiSelect = Boolean(groupId && multiSelectGroups.has(groupId));
    let isCorrect: boolean;

    if (isMultiSelect) {
      let keys = multiSelectKeys.get(groupId!);
      if (!keys) {
        keys = collectMultiSelectKeys(multiSelectGroups.get(groupId!));
        multiSelectKeys.set(groupId!, keys);
      }
      const seen = multiSelectSeen.get(groupId!) ?? new Set<string>();
      multiSelectSeen.set(groupId!, seen);
      isCorrect = gradeMultiSelectAnswer(value, keys, seen);
    } else {
      isCorrect = matchAnswer(value, question.acceptedAnswers);
    }

    if (isCorrect) {
      rawScore += question.points;
      correctCount += 1;
    } else {
      wrongCount += 1;
    }
  }

  return { rawScore, correctCount, wrongCount, blankCount };
}

/** Grade questions from embedded question groups (with word-limit enforcement). */
export function gradeGroupedQuestions(
  answers: Pick<IAttemptAnswer, "questionId" | "value">[],
  questions: GradableGroupQuestion[]
): number {
  return gradeGroupedQuestionsDetailed(answers, questions).rawScore;
}

export interface EvaluatedQuestionGroupItem {
  questionId: string;
  isCorrect: boolean;
  acceptedAnswers: string[];
}

export interface EvaluatedQuestionGroupsResult {
  results: EvaluatedQuestionGroupItem[];
  correct: number;
  total: number;
}

/**
 * Grade objective question groups (used by lesson warmup and post-vocabulary exercises)
 * and return per-question correctness + acceptedAnswers.
 */
export function evaluateQuestionGroupsPerItem(
  groups: IQuestionGroup[],
  answers: Record<string, string>
): EvaluatedQuestionGroupsResult {
  const results: EvaluatedQuestionGroupItem[] = [];
  let correct = 0;

  for (const group of groups ?? []) {
    const isMultiSelectGroup = group.groupType === "multiple_choice_multiple";
    const multiSelectKeys = isMultiSelectGroup
      ? collectMultiSelectKeys(group.questions ?? [])
      : null;
    const multiSelectSeen = new Set<string>();

    for (const question of group.questions ?? []) {
      const questionId = question._id?.toString() ?? "";
      const acceptedAnswers = [...(question.acceptedAnswers ?? [])];
      const rawValue = answers[questionId] ?? answers[`q:${questionId}`];
      const studentAnswer = typeof rawValue === "string" ? rawValue : "";

      let isCorrect = false;
      if (studentAnswer.trim().length > 0) {
        const withinWordLimit =
          !shouldEnforceWordLimit(group.groupType) ||
          checkWordLimit(studentAnswer, group.config ?? {});
        isCorrect =
          multiSelectKeys && multiSelectKeys.size > 0
            ? gradeMultiSelectAnswer(studentAnswer, multiSelectKeys, multiSelectSeen)
            : withinWordLimit && matchAnswer(studentAnswer, acceptedAnswers);
      }

      if (isCorrect) correct += 1;
      results.push({ questionId, isCorrect, acceptedAnswers });
    }
  }

  return {
    results,
    correct,
    total: results.length,
  };
}

/**
 * Build the immutable result snapshot for an attempt.
 *
 * Numbering is normalized first so the snapshot matches what the candidate saw
 * (canonical per-skill numbering). `questionCount`/`totalPoints` are recomputed
 * here because the exam may have changed between start and submit.
 */
export function buildResultDetails(
  examObj: RawExamObject,
  answers: Pick<IAttemptAnswer, "questionId" | "value">[]
): BuiltResultSnapshot {
  const sections = normalizeExamSectionNumbering(examObj.sections ?? []).sections;
  const answerByQuestionId = new Map(
    answers.map((answer) => [answer.questionId.toString(), answer.value])
  );
  const details: IAttemptResultDetail[] = [];
  let questionCount = 0;
  let totalPoints = 0;

  for (const section of sections) {
    const writingGroupsInSection = (section.questionGroups ?? []).filter(
      (g) => g.groupType === "writing_task_1" || g.groupType === "writing_task_2"
    );
    const singleWritingGroup =
      section.skill === "writing" && writingGroupsInSection.length === 1;

    for (const group of section.questionGroups ?? []) {
      const isMultiSelectGroup = group.groupType === "multiple_choice_multiple";
      const multiSelectKeys = isMultiSelectGroup
        ? collectMultiSelectKeys(group.questions ?? [])
        : null;
      const multiSelectSeen = new Set<string>();
      const groupImageId = getGroupConfigImageId(group);

      for (const question of group.questions ?? []) {
        const studentAnswer =
          answerByQuestionId.get(question._id.toString()) ?? null;
        const acceptedAnswers = question.acceptedAnswers ?? [];

        const isWriting = section.skill === "writing";
        const isOpenEnded = isOpenEndedSkill(section.skill);

        let isCorrect = false;
        if (!isOpenEnded && studentAnswer !== null) {
          const withinWordLimit =
            !shouldEnforceWordLimit(group.groupType) ||
            checkWordLimit(studentAnswer, group.config ?? {});
          isCorrect =
            multiSelectKeys && multiSelectKeys.size > 0
              ? gradeMultiSelectAnswer(
                  studentAnswer,
                  multiSelectKeys,
                  multiSelectSeen
                )
              : withinWordLimit && matchAnswer(studentAnswer, acceptedAnswers);
        }

        if (!isOpenEnded) {
          questionCount += 1;
          totalPoints += question.points ?? 1;
        }

        const rawMediaIds = isWriting
          ? [
              groupImageId,
              ...(question.mediaIds ?? []).map(extractMediaId),
              ...(singleWritingGroup
                ? (section.mediaIds ?? []).map(extractMediaId)
                : []),
            ]
          : (question.mediaIds ?? []).map(extractMediaId);
        const mediaObjectIds: Types.ObjectId[] = [];
        const seenMediaIds = new Set<string>();
        for (const rawId of rawMediaIds) {
          if (!rawId || !/^[0-9a-fA-F]{24}$/.test(rawId) || seenMediaIds.has(rawId)) {
            continue;
          }
          seenMediaIds.add(rawId);
          mediaObjectIds.push(new mongoose.Types.ObjectId(rawId));
        }

        const resolvedPrompt = isWriting
          ? question.prompt?.trim() ||
            section.passageText?.trim() ||
            group.instructions?.trim() ||
            section.instructions?.trim() ||
            ""
          : question.prompt ?? "";
        const resolvedPromptDoc = isWriting
          ? question.promptDoc ??
            (!question.prompt?.trim() ? section.passageDoc : undefined) ??
            undefined
          : question.promptDoc;
        const candidateInstructions =
          group.instructions?.trim() || section.instructions?.trim() || "";
        const resolvedInstructions =
          isWriting &&
          candidateInstructions &&
          candidateInstructions !== resolvedPrompt.trim()
            ? candidateInstructions
            : undefined;
        const resolvedInstructionsDoc =
          isWriting && resolvedInstructions
            ? (group.instructions?.trim() ? group.instructionsDoc : section.instructionsDoc)
            : undefined;

        details.push({
          questionId: question._id,
          questionNumber: question.questionNumber,
          groupType: group.groupType,
          skill: section.skill,
          studentAnswer,
          acceptedAnswers,
          isCorrect,
          explanation: question.explanation ?? null,
          ...(question.explanationDoc ? { explanationDoc: question.explanationDoc } : {}),
          prompt: resolvedPrompt,
          ...(resolvedPromptDoc ? { promptDoc: resolvedPromptDoc } : {}),
          ...(resolvedInstructions ? { instructions: resolvedInstructions } : {}),
          ...(resolvedInstructionsDoc ? { instructionsDoc: resolvedInstructionsDoc } : {}),
          ...(isWriting || mediaObjectIds.length > 0
            ? { mediaIds: mediaObjectIds }
            : {}),
          points: question.points ?? 1,
        });
      }
    }
  }

  return { details, questionCount, totalPoints };
}

export function serializeScores(scores: IAttemptScores = {}): IAttemptScores {
  const safeScores = scores ?? {};
  return {
    listeningRaw: safeScores.listeningRaw,
    listeningBand: safeScores.listeningBand,
    readingRaw: safeScores.readingRaw,
    readingBand: safeScores.readingBand,
    writingTask1Band: safeScores.writingTask1Band,
    writingTask2Band: safeScores.writingTask2Band,
    writingBand: safeScores.writingBand,
    speakingBand: safeScores.speakingBand,
    overallBand: safeScores.overallBand,
  };
}
