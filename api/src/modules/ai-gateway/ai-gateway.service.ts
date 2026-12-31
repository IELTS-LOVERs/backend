import mongoose, { Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { VN_TIMEZONE, vnDayEndUtc, vnDayStartUtc } from "../practice/vn-date.util.js";
import { UserModel } from "../users/user.model.js";
import { AiJobModel, type AiJobType, type IAiJob, type IAiJobTargetRef } from "./ai-job.model.js";
import { failAiJobTarget } from "./ai-job-target.js";
import { aiQuotaService, type AiQuotaService } from "./ai-quota.service.js";
import {
  AI_FEATURES,
  AiSettingsModel,
  getAiSettings,
  type AiFeature,
  type IAiSettings,
} from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";
import type { GetAiUsageQuery, UpdateAiSettingsInput } from "./ai-gateway.validation.js";

export interface SerializedAiJob {
  id: string;
  type: AiJobType;
  status: IAiJob["status"];
  progress: number;
  stage?: string;
  attempts: number;
  error?: { code: string; message: string };
  resultRef?: { collection: string; id: string };
  createdAt: Date;
  updatedAt: Date;
}

export function serializeAiJob(job: IAiJob): SerializedAiJob {
  return {
    id: job._id.toString(),
    type: job.type,
    status: job.status,
    progress: job.progress ?? 0,
    ...(job.stage ? { stage: job.stage } : {}),
    attempts: job.attempts ?? 0,
    ...(job.error?.code ? { error: job.error } : {}),
    ...(job.resultRef?.id
      ? {
          resultRef: {
            collection: job.resultRef.collection,
            id: job.resultRef.id.toString(),
          },
        }
      : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export async function enqueueAiJob(
  input: {
    type: AiJobType;
    feature: AiFeature;
    requestedBy: string;
    targetRef: { kind: IAiJobTargetRef["kind"]; id: string | Types.ObjectId };
    idempotencyKey: string;
    payload?: Record<string, unknown>;
  },
  quotaService: AiQuotaService = aiQuotaService
): Promise<SerializedAiJob> {
  const activeExisting = await AiJobModel.findOne({
    idempotencyKey: input.idempotencyKey,
    status: { $in: ["queued", "running"] },
  }).lean();

  if (activeExisting) {
    throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.", {
      jobId: activeExisting._id.toString(),
    });
  }

  const { reservationId } = await quotaService.reserve(input.requestedBy, input.feature);

  try {
    const created = await AiJobModel.create({
      type: input.type,
      status: "queued",
      requestedBy: new Types.ObjectId(input.requestedBy),
      targetRef: {
        kind: input.targetRef.kind,
        id:
          typeof input.targetRef.id === "string"
            ? new Types.ObjectId(input.targetRef.id)
            : input.targetRef.id,
      },
      idempotencyKey: input.idempotencyKey,
      quotaReservationId: reservationId,
      payload: input.payload,
      attempts: 0,
      runAfter: new Date(),
    });

    return serializeAiJob(created as IAiJob);
  } catch (error: unknown) {
    await quotaService.release(reservationId);
    const code = (error as { code?: number })?.code;
    if (code === 11000) {
      throw new ConflictError("AI_JOB_IN_PROGRESS", "Yêu cầu AI đang được xử lý.");
    }
    throw error;
  }
}

export async function getAiJobForUser(
  jobId: string,
  actor: { id: string; role: string }
): Promise<SerializedAiJob> {
  const job = await AiJobModel.findById(jobId).lean();
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ AI.");
  }

  if (actor.role !== "admin" && job.requestedBy.toString() !== actor.id) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền xem tác vụ AI này.");
  }

  return serializeAiJob(job as IAiJob);
}

export async function getSettings(): Promise<IAiSettings> {
  return getAiSettings();
}

export async function updateSettings(
  input: UpdateAiSettingsInput,
  actorId: string
): Promise<IAiSettings> {
  const current = await getAiSettings();
  const now = new Date();
  const actorObjId = new Types.ObjectId(actorId);

  const nextModels = {
    ...current.models,
    ...(input.models ?? {}),
  };

  const nextQuotas = {
    FREE: { ...current.quotas.FREE },
    PRO: { ...current.quotas.PRO },
    staff: {
      unlimited: input.quotas?.staff?.unlimited ?? current.quotas.staff.unlimited,
    },
  };

  for (const feature of AI_FEATURES) {
    if (input.quotas?.FREE?.[feature]) {
      nextQuotas.FREE[feature] = input.quotas.FREE[feature];
    }
    if (input.quotas?.PRO?.[feature]) {
      nextQuotas.PRO[feature] = input.quotas.PRO[feature];
    }
  }

  const nextFeatureToggles = {
    ...current.featureToggles,
    ...(input.featureToggles ?? {}),
  };

  const nextFreeTierPolicy = {
    ...current.freeTierPolicy,
    ...(input.freeTierPolicy ?? {}),
  };

  const nextGuidelines: IAiSettings["guidelines"] = {
    ...(current.guidelines ?? {}),
  };

  for (const key of ["writing_feedback", "speaking_feedback"] as const) {
    const incoming = input.guidelines?.[key];
    if (incoming !== undefined) {
      const prev = current.guidelines?.[key];
      const changed = incoming.text !== (prev?.text ?? "");
      nextGuidelines[key] = {
        text: incoming.text,
        version: changed ? (prev?.version ?? 0) + 1 : prev?.version ?? 1,
        updatedBy: changed ? actorObjId : prev?.updatedBy ?? actorObjId,
        updatedAt: changed ? now : prev?.updatedAt ?? now,
      };
    }
  }

  const setDoc: Record<string, unknown> = {
    models: nextModels,
    quotas: nextQuotas,
    guidelines: nextGuidelines,
    featureToggles: nextFeatureToggles,
    freeTierPolicy: nextFreeTierPolicy,
  };
  const unsetDoc: Record<string, unknown> = {};

  if (input.monthlyBudgetUsd === null) {
    unsetDoc.monthlyBudgetUsd = 1;
  } else if (input.monthlyBudgetUsd !== undefined) {
    setDoc.monthlyBudgetUsd = input.monthlyBudgetUsd;
  }

  const updateQuery: Record<string, unknown> = { $set: setDoc };
  if (Object.keys(unsetDoc).length > 0) {
    updateQuery.$unset = unsetDoc;
  }

  const updated = await AiSettingsModel.findOneAndUpdate(
    { _id: "global" },
    updateQuery,
    { upsert: true, returnDocument: "after", runValidators: true }
  ).lean();

  if (!updated) {
    throw new NotFoundError("Không tìm thấy cấu hình AI.");
  }

  return updated as IAiSettings;
}

export interface AiUsageReportRow {
  key: string;
  label?: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  errorCount: number;
}

export async function getUsageReport(
  query: GetAiUsageQuery
): Promise<{ rows: AiUsageReportRow[]; totalCostUsd: number }> {
  const startUtc = vnDayStartUtc(query.from);
  const endUtc = vnDayEndUtc(query.to);
  if (startUtc > endUtc) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Ngày bắt đầu phải nhỏ hơn hoặc bằng ngày kết thúc."
    );
  }

  const match: Record<string, unknown> = {
    createdAt: { $gte: startUtc, $lte: endUtc },
    ...(query.feature ? { feature: query.feature } : {}),
  };

  let groupId: unknown;
  if (query.groupBy === "day") {
    groupId = {
      $dateToString: {
        format: "%Y-%m-%d",
        date: "$createdAt",
        timezone: VN_TIMEZONE,
      },
    };
  } else if (query.groupBy === "feature") {
    groupId = "$feature";
  } else {
    groupId = { $ifNull: [{ $toString: "$userId" }, "system"] };
  }

  const aggRows = await AiUsageLogModel.aggregate<{
    _id: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    errorCount: number;
  }>([
    { $match: match },
    {
      $group: {
        _id: groupId,
        requests: { $sum: 1 },
        inputTokens: { $sum: "$inputTokens" },
        outputTokens: { $sum: "$outputTokens" },
        costUsd: { $sum: "$costUsd" },
        errorCount: {
          $sum: { $cond: [{ $eq: ["$status", "error"] }, 1, 0] },
        },
      },
    },
    { $sort: query.groupBy === "day" ? { _id: 1 } : { costUsd: -1, requests: -1 } },
  ]);

  let userMap = new Map<string, { fullName?: string; email?: string }>();
  if (query.groupBy === "user") {
    const validIds = aggRows
      .map((r) => r._id)
      .filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length > 0) {
      const users = await UserModel.find({ _id: { $in: validIds } })
        .select("fullName email")
        .lean();
      userMap = new Map(users.map((u) => [u._id.toString(), u]));
    }
  }

  const rows: AiUsageReportRow[] = aggRows.map((r) => {
    const user = query.groupBy === "user" ? userMap.get(r._id) : undefined;
    return {
      key: r._id,
      ...(user ? { label: user.fullName ?? user.email } : {}),
      requests: r.requests,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: Number(r.costUsd.toFixed(6)),
      errorCount: r.errorCount,
    };
  });

  const totalCostUsd = Number(rows.reduce((sum, r) => sum + r.costUsd, 0).toFixed(6));
  return { rows, totalCostUsd };
}

export async function cancelAiJob(
  jobId: string,
  quotaService: AiQuotaService = aiQuotaService
): Promise<SerializedAiJob> {
  const existing = await AiJobModel.findById(jobId).lean();
  if (!existing) {
    throw new NotFoundError("Không tìm thấy tác vụ AI.");
  }

  if (existing.status === "succeeded" || existing.status === "failed" || existing.status === "cancelled") {
    throw new ConflictError("CONFLICT", "Tác vụ AI đã kết thúc, không thể hủy.");
  }

  const cancelled = await AiJobModel.findOneAndUpdate(
    { _id: jobId, status: { $in: ["queued", "running"] } },
    {
      $set: { status: "cancelled", finishedAt: new Date() },
      $unset: { lockedUntil: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!cancelled) {
    throw new ConflictError("CONFLICT", "Tác vụ AI đã kết thúc, không thể hủy.");
  }

  await Promise.all([
    failAiJobTarget(cancelled as IAiJob, {
      code: "AI_JOB_CANCELLED",
      message: "Tác vụ AI đã bị hủy.",
    }),
    cancelled.quotaReservationId && quotaService.release(cancelled.quotaReservationId),
  ]);

  return serializeAiJob(cancelled as IAiJob);
}

export async function getAiHealth(): Promise<{
  configured: boolean;
  enabled: boolean;
  lastOkAt: Date | null;
  lastErrorAt: Date | null;
  worker: {
    enabled: boolean;
    queued: number;
    running: number;
  };
}> {
  const [settings, queued, running] = await Promise.all([
    getAiSettings(),
    AiJobModel.countDocuments({ status: "queued" }),
    AiJobModel.countDocuments({ status: "running" }),
  ]);

  return {
    configured: Boolean(env.OPENROUTER_API_KEY?.trim()),
    enabled: env.AI_FEATURES_ENABLED,
    lastOkAt: settings.lastOkAt ?? null,
    lastErrorAt: settings.lastErrorAt ?? null,
    worker: {
      enabled: env.AI_WORKER_ENABLED,
      queued,
      running,
    },
  };
}
