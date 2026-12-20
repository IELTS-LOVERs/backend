import type { Types } from "mongoose";
import {
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../common/errors/AppError.js";
import { countEssayWords, normalizeEssayText } from "../../common/utils/essay-text.util.js";
import { calculateWritingBand, roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { chatJson } from "../ai-gateway/ai-json.js";
import type { IAiJob } from "../ai-gateway/ai-job.model.js";
import {
  AiJobWorker,
  defaultAiJobWorker,
  type AiJobHandlerResult,
  type AiJobRun,
} from "../ai-gateway/ai-job.worker.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { getPrompt } from "../ai-gateway/prompt-registry.js";
import { AttemptModel, type IAttempt, type IWritingOutline } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import {
  AiWritingFeedbackModel,
  type IAiWritingTaskCriteria,
  type IAiWritingTaskCriteriaComments,
  type IAiWritingTaskFeedback,
  type IAiWritingUsage,
} from "./ai-writing-feedback.model.js";
import { locateErrorsSequentially, locateQuoteOffsets } from "./quote-locator.util.js";

interface WorkerWritingTaskInput {
  task: 1 | 2;
  questionId: Types.ObjectId;
  taskPrompt: string;
  writingTaskType?: string;
  bandDescriptors?: string;
  writingOutline?: string;
  normalizedEssay: string;
  wordCount: number;
}

function formatWritingOutline(outline?: IWritingOutline): string | undefined {
  if (!outline) return undefined;
  const parts: string[] = [];
  if (outline.task === 1 && outline.task1) {
    if (outline.task1.diagramAbout?.trim()) {
      parts.push(`Biểu đồ nói về: ${outline.task1.diagramAbout.trim()}`);
    }
    if (outline.task1.overview?.trim()) {
      parts.push(`Overview: ${outline.task1.overview.trim()}`);
    }
    for (const bg of outline.task1.bodyGroups ?? []) {
      parts.push(`Nhóm thân bài (${bg.label}): ${bg.details}`);
    }
  } else if (outline.task === 2 && outline.task2) {
    if (outline.task2.position?.trim()) {
      parts.push(`Lập trường: ${outline.task2.position.trim()}`);
    }
    if (outline.task2.organisation) {
      parts.push(`Cấu trúc: ${outline.task2.organisation}`);
    }
    (outline.task2.paragraphs ?? []).forEach((p, idx) => {
      const segs = [
        p.point ? `P: ${p.point}` : "",
        p.explanation ? `E: ${p.explanation}` : "",
        p.example ? `Ex: ${p.example}` : "",
        p.link ? `L: ${p.link}` : "",
      ].filter(Boolean);
      if (segs.length > 0) {
        parts.push(`Đoạn ${idx + 1}: ${segs.join(" | ")}`);
      }
    });
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

interface ExamWritingGroupMeta {
  questionId: Types.ObjectId;
  prompt: string;
  writingTaskType?: string;
  bandDescriptors?: string;
}

async function loadExamWritingMeta(
  examId: Types.ObjectId
): Promise<Map<1 | 2, ExamWritingGroupMeta>> {
  const meta = new Map<1 | 2, ExamWritingGroupMeta>();
  const exam = (await ExamModel.findById(examId).select("sections").lean()) as {
    sections?: Array<{
      passageText?: string;
      instructions?: string;
      questionGroups?: Array<{
        groupType?: string;
        instructions?: string;
        config?: Record<string, unknown>;
        questions?: Array<{ _id: Types.ObjectId; prompt?: string }>;
      }>;
    }>;
  } | null;

  for (const section of exam?.sections ?? []) {
    for (const group of section.questionGroups ?? []) {
      const task: 1 | 2 | null =
        group.groupType === "writing_task_1"
          ? 1
          : group.groupType === "writing_task_2"
            ? 2
            : null;
      if (task === null || meta.has(task)) continue;

      const firstQ = group.questions?.[0];
      if (!firstQ) continue;

      const prompt =
        firstQ.prompt?.trim() ||
        section.passageText?.trim() ||
        group.instructions?.trim() ||
        section.instructions?.trim() ||
        "";

      const writingTaskType =
        typeof group.config?.writingTaskType === "string"
          ? group.config.writingTaskType
          : undefined;
      const bandDescriptors =
        typeof group.config?.bandDescriptors === "string"
          ? group.config.bandDescriptors
          : undefined;

      meta.set(task, {
        questionId: firstQ._id,
        prompt,
        writingTaskType,
        bandDescriptors,
      });
    }
  }

  return meta;
}

async function buildWorkerTasks(attempt: IAttempt): Promise<WorkerWritingTaskInput[]> {
  const examMeta = await loadExamWritingMeta(attempt.examId);
  const byTask = new Map<1 | 2, WorkerWritingTaskInput>();

  for (const detail of attempt.resultDetails ?? []) {
    const task: 1 | 2 | null =
      detail.groupType === "writing_task_1"
        ? 1
        : detail.groupType === "writing_task_2"
          ? 2
          : null;
    if (task === null || byTask.has(task)) continue;

    const normalizedEssay = normalizeEssayText(detail.studentAnswer ?? "");
    const wordCount = countEssayWords(normalizedEssay);
    if (wordCount === 0) continue;

    const liveMeta = examMeta.get(task);
    const outline = (attempt.writingOutlines ?? []).find(
      (o) => o.task === task || o.questionId.toString() === detail.questionId.toString()
    );

    byTask.set(task, {
      task,
      questionId: detail.questionId,
      taskPrompt: detail.prompt?.trim() || liveMeta?.prompt || `IELTS Writing Task ${task}`,
      writingTaskType: liveMeta?.writingTaskType,
      bandDescriptors: liveMeta?.bandDescriptors,
      writingOutline: formatWritingOutline(outline),
      normalizedEssay,
      wordCount,
    });
  }

  if (byTask.size === 0) {
    for (const [task, liveMeta] of examMeta.entries()) {
      const answer = (attempt.answers ?? []).find(
        (a) => a.questionId.toString() === liveMeta.questionId.toString()
      );
      const normalizedEssay = normalizeEssayText(answer?.value ?? "");
      const wordCount = countEssayWords(normalizedEssay);
      if (wordCount === 0) continue;

      const outline = (attempt.writingOutlines ?? []).find(
        (o) => o.task === task || o.questionId.toString() === liveMeta.questionId.toString()
      );

      byTask.set(task, {
        task,
        questionId: liveMeta.questionId,
        taskPrompt: liveMeta.prompt || `IELTS Writing Task ${task}`,
        writingTaskType: liveMeta.writingTaskType,
        bandDescriptors: liveMeta.bandDescriptors,
        writingOutline: formatWritingOutline(outline),
        normalizedEssay,
        wordCount,
      });
    }
  }

  return [...byTask.values()].sort((a, b) => a.task - b.task);
}

export async function handleWritingFeedbackJob(
  job: IAiJob,
  run?: AiJobRun
): Promise<AiJobHandlerResult> {
  const attemptId = job.targetRef.id;
  await run?.ensureLease();

  await AiWritingFeedbackModel.updateOne(
    run ? { attemptId, $or: [
      { jobId: job._id, status: { $in: ["queued", "running", "succeeded"] } },
      { jobId: { $exists: false }, status: "queued", requestedBy: job.requestedBy },
    ] } : { attemptId },
    { $set: { status: "running", jobId: job._id }, $unset: { errorMessage: 1 } }
  );

  try {
    const attempt = (await AttemptModel.findById(attemptId).lean()) as IAttempt | null;
    if (!attempt) {
      throw new NotFoundError("Không tìm thấy bài làm để chấm AI.");
    }

    const tasksInput = await buildWorkerTasks(attempt);
    if (tasksInput.length === 0) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Bài viết quá ngắn hoặc trống, không thể chấm AI."
      );
    }

    const settings = await getAiSettings();
    const promptDef = getPrompt("writing.feedback.v2");

    const taskResults: IAiWritingTaskFeedback[] = [];
    const totalUsage: IAiWritingUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let usedModel = "";

    for (const item of tasksInput) {
      await run?.ensureLease();
      const res = await chatJson({
        feature: "writing_feedback",
        promptKey: promptDef.key,
        promptVersion: promptDef.version,
        system: promptDef.system(settings),
        user: promptDef.user({
          task: item.task,
          taskPrompt: item.taskPrompt,
          writingTaskType: item.writingTaskType,
          bandDescriptors: item.bandDescriptors,
          writingOutline: item.writingOutline,
          normalizedEssay: item.normalizedEssay,
          wordCount: item.wordCount,
        }),
        schema: promptDef.schema,
        maxTokens: promptDef.maxTokens,
        userId: job.requestedBy.toString(),
        jobId: job._id.toString(),
      });

      const { data } = res;
      if (item.task === 1) {
        if (
          typeof data.criteria.ta !== "number" ||
          typeof data.criteriaComments.ta !== "string" ||
          !data.criteriaComments.ta.trim()
        ) {
          throw new ServiceUnavailableError(
            "AI_INVALID_RESPONSE",
            "AI thiếu điểm hoặc nhận xét Task Achievement (TA) cho Task 1."
          );
        }
      } else {
        if (
          typeof data.criteria.tr !== "number" ||
          typeof data.criteriaComments.tr !== "string" ||
          !data.criteriaComments.tr.trim()
        ) {
          throw new ServiceUnavailableError(
            "AI_INVALID_RESPONSE",
            "AI thiếu điểm hoặc nhận xét Task Response (TR) cho Task 2."
          );
        }
      }

      const taOrTr = item.task === 1 ? data.criteria.ta! : data.criteria.tr!;
      const taskBand = roundIeltsBand(
        (taOrTr + data.criteria.cc + data.criteria.lr + data.criteria.gra) / 4
      );

      const criteria: IAiWritingTaskCriteria = {
        ...(item.task === 1 ? { ta: data.criteria.ta } : { tr: data.criteria.tr }),
        cc: data.criteria.cc,
        lr: data.criteria.lr,
        gra: data.criteria.gra,
      };
      const criteriaComments: IAiWritingTaskCriteriaComments = {
        ...(item.task === 1
          ? { ta: data.criteriaComments.ta }
          : { tr: data.criteriaComments.tr }),
        cc: data.criteriaComments.cc,
        lr: data.criteriaComments.lr,
        gra: data.criteriaComments.gra,
      };

      const locatedErrors = locateErrorsSequentially(item.normalizedEssay, data.errors).map(
        (err) => ({
          quote: err.quote,
          category: err.category,
          severity: err.severity,
          explanationVi: err.explanationVi,
          correction: err.correction,
          start: err.start,
          end: err.end,
          ...(err.unlocated ? { unlocated: true } : {}),
        })
      );

      const locatedRewrites = data.bandUpRewrites.map((rw) => {
        const loc = locateQuoteOffsets(item.normalizedEssay, rw.quote, 0);
        return {
          quote: rw.quote,
          rewrite: rw.rewrite,
          targetBand: rw.targetBand,
          rationaleVi: rw.rationaleVi,
          start: loc.start,
          end: loc.end,
        };
      });

      taskResults.push({
        task: item.task,
        questionId: item.questionId,
        criteria,
        criteriaComments,
        taskBand,
        strengths: data.strengths,
        priorities: data.priorities,
        errors: locatedErrors,
        bandUpRewrites: locatedRewrites,
        overallCommentVi: data.overallCommentVi,
        wordCount: item.wordCount,
      });

      usedModel = res.model;
      totalUsage.inputTokens += res.usage.promptTokens;
      totalUsage.outputTokens += res.usage.completionTokens;
      totalUsage.costUsd = Number((totalUsage.costUsd + res.usage.costUsd).toFixed(6));
    }

    const t1Band = taskResults.find((t) => t.task === 1)?.taskBand;
    const t2Band = taskResults.find((t) => t.task === 2)?.taskBand;
    const overallWritingScore =
      t1Band !== undefined && t2Band !== undefined
        ? calculateWritingBand(t1Band, t2Band)
        : (t1Band ?? t2Band);

    const guidelineVersion = settings.guidelines?.writing_feedback?.version;

    await run?.ensureLease();
    const updated = await AiWritingFeedbackModel.findOneAndUpdate(
      run ? { attemptId, jobId: job._id, status: "running" } : { attemptId },
      {
        $set: {
          studentId: attempt.studentId,
          requestedBy: job.requestedBy,
          status: "succeeded",
          tasks: taskResults,
          ...(overallWritingScore !== undefined ? { overallWritingScore } : {}),
          model: usedModel,
          promptVersion: promptDef.version,
          ...(guidelineVersion !== undefined ? { guidelineVersion } : {}),
          usage: totalUsage,
          jobId: job._id,
        },
        $unset: { errorMessage: 1 },
        $setOnInsert: { runCount: 1 },
      },
      { upsert: !run, returnDocument: "after", setDefaultsOnInsert: true }
    );

    if (!updated) throw new NotFoundError("Không tìm thấy yêu cầu AI Writing Feedback đang xử lý.");
    return {
      collection: AiWritingFeedbackModel.collection.name,
      id: updated._id,
    };
  } catch (error: unknown) {
    if (run) throw error;
    const message =
      error instanceof Error ? error.message.slice(0, 1000) : "Lỗi xử lý AI Writing Feedback.";
    await AiWritingFeedbackModel.updateOne(
      { attemptId },
      { $set: { status: "failed", errorMessage: message } }
    ).catch(() => undefined);
    throw error;
  }
}

export function registerWritingFeedbackHandler(
  worker: AiJobWorker = defaultAiJobWorker
): void {
  worker.registerHandler("writing_feedback", handleWritingFeedbackJob);
}
