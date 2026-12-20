import type { Types } from "mongoose";
import {
  BadRequestError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { chatJson } from "../ai-gateway/ai-json.js";
import type { IAiJob } from "../ai-gateway/ai-job.model.js";
import {
  AiJobWorker,
  defaultAiJobWorker,
  type AiJobHandlerResult,
  type AiJobRun,
} from "../ai-gateway/ai-job.worker.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import type { OpenRouterClient } from "../ai-gateway/openrouter.client.js";
import {
  getPrompt,
  type SpeakingFeedbackV2InputQuestion,
} from "../ai-gateway/prompt-registry.js";
import {
  alignSentencesToSpeech,
  analyzeAudioProsody,
  type AudioProsodyResult,
} from "../ai-gateway/stt.adapter.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import {
  SpeakingRecordingModel,
  type ISpeakingRecording,
} from "../speaking/speaking-recording.model.js";
import {
  AiSpeakingFeedbackModel,
  type IAiSpeakingQuestionFeedback,
  type IAiSpeakingUsage,
} from "./ai-speaking-feedback.model.js";
import { computeFluencyMetrics, type FluencyMetrics } from "./fluency-metrics.js";

interface ExamSpeakingQuestionMeta {
  questionId: string;
  orderIndex: number;
  part: 1 | 2 | 3;
  promptText: string;
}

async function readObjectBuffer(bucket: string, key: string): Promise<Buffer> {
  const stream = await minioClient.getObject(bucket, key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function loadExamSpeakingMeta(
  examId: Types.ObjectId
): Promise<Map<string, ExamSpeakingQuestionMeta>> {
  const meta = new Map<string, ExamSpeakingQuestionMeta>();
  const exam = (await ExamModel.findById(examId).select("sections").lean()) as {
    sections?: Array<{
      skill?: string;
      part?: number;
      instructions?: string;
      questionGroups?: Array<{
        instructions?: string;
        config?: Record<string, unknown>;
        questions?: Array<{ _id: Types.ObjectId; prompt?: string }>;
      }>;
    }>;
  } | null;

  let orderIndex = 0;
  const speakingSections = (exam?.sections ?? [])
    .filter((s) => s.skill === "speaking")
    .sort((a, b) => (a.part ?? 0) - (b.part ?? 0));

  for (const section of speakingSections) {
    const part: 1 | 2 | 3 =
      section.part === 2 ? 2 : section.part === 3 ? 3 : 1;

    for (const group of section.questionGroups ?? []) {
      const cueCard =
        typeof group.config?.cueCard === "string" ? group.config.cueCard.trim() : "";
      const bulletPoints = Array.isArray(group.config?.bulletPoints)
        ? (group.config.bulletPoints as unknown[])
            .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
            .map((b) => `- ${b.trim()}`)
        : [];

      for (const q of group.questions ?? []) {
        const basePrompt =
          q.prompt?.trim() ||
          cueCard ||
          group.instructions?.trim() ||
          section.instructions?.trim() ||
          `Speaking Part ${part}`;
        const promptText =
          bulletPoints.length > 0
            ? `${basePrompt}\n${bulletPoints.join("\n")}`
            : basePrompt;

        meta.set(q._id.toString(), {
          questionId: q._id.toString(),
          orderIndex: orderIndex++,
          part,
          promptText,
        });
      }
    }
  }

  return meta;
}

interface AnalyzedQuestionStep1 {
  recording: ISpeakingRecording;
  questionIdStr: string;
  part: 1 | 2 | 3;
  promptText: string;
  transcript: AudioProsodyResult["transcript"];
  metrics: FluencyMetrics;
  prosody: AudioProsodyResult["prosody"] & { pronunciationBand: number };
}

export interface SpeakingFeedbackWorkerDeps {
  client?: OpenRouterClient;
  run?: AiJobRun;
}

function isAiJobRun(value: unknown): value is AiJobRun {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AiJobRun).ensureLease === "function"
  );
}

export async function handleSpeakingFeedbackJob(
  job: IAiJob,
  runOrDeps?: AiJobRun | SpeakingFeedbackWorkerDeps
): Promise<AiJobHandlerResult> {
  const deps = isAiJobRun(runOrDeps) ? undefined : runOrDeps;
  const run = isAiJobRun(runOrDeps) ? runOrDeps : deps?.run;
  const attemptId = job.targetRef.id;

  await AiSpeakingFeedbackModel.updateOne(
    run ? { attemptId, $or: [
      { jobId: job._id, status: { $in: ["queued", "running", "succeeded"] } },
      { jobId: { $exists: false }, status: "queued", requestedBy: job.requestedBy },
    ] } : { attemptId },
    { $set: { status: "running", jobId: job._id }, $unset: { errorMessage: 1 } }
  );

  try {
    const attempt = (await AttemptModel.findById(attemptId).lean()) as IAttempt | null;
    if (!attempt) {
      throw new NotFoundError("Không tìm thấy bài làm để chấm AI Speaking.");
    }

    const [examMeta, rawRecordings, settings] = await Promise.all([
      loadExamSpeakingMeta(attempt.examId),
      SpeakingRecordingModel.find({
        attemptId,
        isSelected: true,
        status: "uploaded",
      })
        .sort({ part: 1, take: -1 })
        .lean() as Promise<ISpeakingRecording[]>,
      getAiSettings(),
    ]);

    if (!rawRecordings || rawRecordings.length === 0) {
      throw new BadRequestError(
        "RECORDING_INVALID",
        "Chưa có bản thu âm hợp lệ để chấm AI Speaking."
      );
    }

    // Deduplicate by questionId (prefer first due to sort) and order by exam question order
    const byQuestion = new Map<string, ISpeakingRecording>();
    for (const rec of rawRecordings) {
      const qId = rec.questionId.toString();
      if (!byQuestion.has(qId)) {
        byQuestion.set(qId, rec);
      }
    }

    const orderedRecordings = [...byQuestion.values()].sort((a, b) => {
      const ordA = examMeta.get(a.questionId.toString())?.orderIndex ?? Number.MAX_SAFE_INTEGER;
      const ordB = examMeta.get(b.questionId.toString())?.orderIndex ?? Number.MAX_SAFE_INTEGER;
      if (ordA !== ordB) return ordA - ordB;
      return a.part - b.part;
    });

    const mediaIds = [...new Set(orderedRecordings.map((r) => r.mediaId.toString()))];
    const mediaDocs = (await MediaModel.find({
      _id: { $in: mediaIds },
    })
      .select("key mimeType")
      .lean()) as Array<{ _id: Types.ObjectId; key?: string; mimeType?: string }>;
    const mediaMap = new Map(mediaDocs.map((m) => [m._id.toString(), m]));

    const step1Results: AnalyzedQuestionStep1[] = [];
    const totalUsage: IAiSpeakingUsage = {
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 0,
      costUsd: 0,
    };
    let audioModel = "";

    for (const rec of orderedRecordings) {
      await run?.ensureLease();
      const media = mediaMap.get(rec.mediaId.toString());
      if (!media?.key) {
        throw new BadRequestError(
          "RECORDING_INVALID",
          "Không tìm thấy tệp âm thanh cho bản thu âm."
        );
      }

      const audioBuffer = await readObjectBuffer(env.MINIO_BUCKET, media.key);
      const qIdStr = rec.questionId.toString();
      const qMeta = examMeta.get(qIdStr);
      const promptText = qMeta?.promptText ?? `Speaking Part ${rec.part}`;

      const prosodyRes = await analyzeAudioProsody(
        {
          audioBuffer,
          mimeType: rec.mimeType || media.mimeType || "audio/webm",
          promptText,
          part: rec.part,
          speechActivity: rec.speechActivity ?? [],
          userId: job.requestedBy.toString(),
          jobId: job._id.toString(),
        },
        deps?.client ? { client: deps.client } : undefined
      );

      const segments =
        !prosodyRes.transcript.hasNativeTimestamps && prosodyRes.transcript.segments.length === 0
          ? alignSentencesToSpeech(prosodyRes.transcript.text, rec.speechActivity ?? [])
          : prosodyRes.transcript.segments;

      const durationSec = (rec.durationMs ?? 0) / 1000;
      const metrics = computeFluencyMetrics(
        prosodyRes.transcript.text,
        segments,
        rec.speechActivity ?? [],
        durationSec
      );

      audioModel = prosodyRes.model;
      totalUsage.inputTokens += prosodyRes.usage.inputTokens;
      totalUsage.outputTokens += prosodyRes.usage.outputTokens;
      totalUsage.costUsd = Number((totalUsage.costUsd + prosodyRes.usage.costUsd).toFixed(6));
      totalUsage.audioSeconds = Number(
        (totalUsage.audioSeconds + (durationSec > 0 ? durationSec : metrics.speakingSec)).toFixed(2)
      );

      step1Results.push({
        recording: rec,
        questionIdStr: qIdStr,
        part: rec.part,
        promptText,
        transcript: {
          text: prosodyRes.transcript.text,
          segments,
          hasNativeTimestamps: prosodyRes.transcript.hasNativeTimestamps,
        },
        metrics,
        prosody: {
          pronunciationBand: roundIeltsBand(prosodyRes.pronunciationBand),
          intonationVi: prosodyRes.prosody.intonationVi,
          stressVi: prosodyRes.prosody.stressVi,
          endingSoundsVi: prosodyRes.prosody.endingSoundsVi,
          rhythmVi: prosodyRes.prosody.rhythmVi,
          overallPronunciationVi: prosodyRes.prosody.overallPronunciationVi,
          audioIssues: prosodyRes.prosody.audioIssues ?? [],
        },
      });
    }

    const promptDef = getPrompt("speaking.feedback.v2");
    const step2QuestionsInput: SpeakingFeedbackV2InputQuestion[] = step1Results.map((item) => ({
      questionId: item.questionIdStr,
      part: item.part,
      promptText: item.promptText,
      transcriptText: item.transcript.text,
      metrics: {
        wpm: item.metrics.wpm,
        speakingSec: item.metrics.speakingSec,
        wordCount: item.metrics.wordCount,
        longPausesCount: item.metrics.longPauses.length,
        fillersTotal: item.metrics.fillers.total,
        fillersPerMinute: item.metrics.fillersPerMinute,
      },
      prosody: {
        pronunciationBand: item.prosody.pronunciationBand,
        intonationVi: item.prosody.intonationVi,
        stressVi: item.prosody.stressVi,
        endingSoundsVi: item.prosody.endingSoundsVi,
        rhythmVi: item.prosody.rhythmVi,
        overallPronunciationVi: item.prosody.overallPronunciationVi ?? "",
      },
    }));

    await run?.ensureLease();
    const evalRes = await chatJson({
      client: deps?.client,
      feature: "speaking_feedback",
      promptKey: promptDef.key,
      promptVersion: promptDef.version,
      system: promptDef.system(settings),
      user: promptDef.user({ questions: step2QuestionsInput }),
      schema: promptDef.schema,
      maxTokens: promptDef.maxTokens,
      userId: job.requestedBy.toString(),
      jobId: job._id.toString(),
    });

    totalUsage.inputTokens += evalRes.usage.promptTokens;
    totalUsage.outputTokens += evalRes.usage.completionTokens;
    totalUsage.costUsd = Number((totalUsage.costUsd + evalRes.usage.costUsd).toFixed(6));

    const avgP =
      step1Results.reduce((sum, item) => sum + item.prosody.pronunciationBand, 0) /
      step1Results.length;
    const pBand = roundIeltsBand(avgP);

    const prosodySummary =
      step1Results
        .map((item) => item.prosody.overallPronunciationVi?.trim())
        .filter((s): s is string => Boolean(s))
        .join(" ")
        .slice(0, 800) || "Phát âm được đánh giá trực tiếp từ âm thanh gốc.";

    const criteria = {
      fc: evalRes.data.criteria.fc,
      lr: evalRes.data.criteria.lr,
      gra: evalRes.data.criteria.gra,
      p: pBand,
    };

    const criteriaComments = {
      fc: evalRes.data.criteriaComments.fc,
      lr: evalRes.data.criteriaComments.lr,
      gra: evalRes.data.criteriaComments.gra,
      p: prosodySummary,
    };

    const overallBand = roundIeltsBand(
      (criteria.fc + criteria.lr + criteria.gra + criteria.p) / 4
    );

    const evalByQuestionId = new Map(
      evalRes.data.perQuestion.map((q) => [q.questionId, q])
    );

    const perQuestion: IAiSpeakingQuestionFeedback[] = step1Results.map((item, idx) => {
      const qEval =
        evalByQuestionId.get(item.questionIdStr) ?? evalRes.data.perQuestion[idx];

      return {
        questionId: item.recording.questionId,
        recordingId: item.recording._id,
        part: item.part,
        transcript: item.transcript,
        metrics: item.metrics,
        prosody: item.prosody,
        strengths: qEval?.strengths ?? [],
        issues: qEval?.issues ?? [],
        improvedAnswer: qEval?.improvedAnswer ?? item.transcript.text.slice(0, 800),
        ...(qEval?.improvedVocab !== undefined ? { improvedVocab: qEval.improvedVocab } : {}),
        ...(qEval?.improvedIdea !== undefined ? { improvedIdea: qEval.improvedIdea } : {}),
        upgradedVocabulary: qEval?.upgradedVocabulary ?? [],
      };
    });

    const guidelineVersion = settings.guidelines?.speaking_feedback?.version;

    await run?.ensureLease();
    const updated = await AiSpeakingFeedbackModel.findOneAndUpdate(
      run ? { attemptId, jobId: job._id, status: "running" } : { attemptId },
      {
        $set: {
          studentId: attempt.studentId,
          examId: attempt.examId,
          requestedBy: job.requestedBy,
          status: "succeeded",
          promptVersion: promptDef.key,
          ...(guidelineVersion !== undefined ? { guidelineVersion } : {}),
          model: evalRes.model,
          ...(audioModel ? { audioModel } : {}),
          perQuestion,
          criteria,
          criteriaComments,
          overallBand,
          overallCommentVi: evalRes.data.overallCommentVi,
          usage: totalUsage,
          jobId: job._id,
        },
        $unset: { errorMessage: 1 },
        $setOnInsert: { runCount: 1 },
      },
      { upsert: !run, returnDocument: "after", setDefaultsOnInsert: true }
    );

    if (!updated) throw new NotFoundError("Không tìm thấy yêu cầu AI Speaking Feedback đang xử lý.");
    return {
      collection: AiSpeakingFeedbackModel.collection.name,
      id: updated._id,
    };
  } catch (error: unknown) {
    if (run) throw error; // The worker owns retries and the final failure transition.
    const message =
      error instanceof Error
        ? error.message.slice(0, 1000)
        : "Lỗi xử lý AI Speaking Feedback.";
    await AiSpeakingFeedbackModel.updateOne(
      { attemptId },
      { $set: { status: "failed", errorMessage: message } }
    ).catch(() => undefined);
    throw error;
  }
}

export function registerSpeakingFeedbackHandler(
  worker: AiJobWorker = defaultAiJobWorker
): void {
  worker.registerHandler("speaking_feedback", handleSpeakingFeedbackJob);
}
