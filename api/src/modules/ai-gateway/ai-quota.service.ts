import { randomUUID } from "node:crypto";
import { ForbiddenError, NotFoundError, TooManyRequestsError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { addDays, toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";
import { UserModel } from "../users/user.model.js";
import { AiQuotaCounterModel } from "./ai-quota-counter.model.js";
import { AI_FEATURES, getAiSettings, type AiFeature } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";

export type QuotaTier = "FREE" | "PRO" | "STAFF";

export interface QuotaTierResolver {
  resolve(userId: string): Promise<QuotaTier>;
}

export interface FeatureQuotaUsage {
  tier: QuotaTier;
  daily: { used: number; limit: number | null };
  monthly: { used: number; limit: number | null };
  resetAt: Date;
}

interface ReservationPayload {
  userId: string;
  feature: AiFeature;
  dailyKey: string;
  monthlyKey: string;
  staff: boolean;
}

function encodeReservation(payload: ReservationPayload): string {
  const raw = [
    payload.userId,
    payload.feature,
    payload.dailyKey,
    payload.monthlyKey,
    payload.staff ? "1" : "0",
    randomUUID(),
  ].join("|");
  return Buffer.from(raw, "utf8").toString("base64url");
}

function decodeReservation(reservationId: string): ReservationPayload | null {
  if (!reservationId) return null;
  try {
    const decoded = Buffer.from(reservationId, "base64url").toString("utf8");
    const parts = decoded.split("|");
    if (parts.length < 5) return null;
    const [userId, feature, dailyKey, monthlyKey, staffFlag] = parts;
    if (!AI_FEATURES.includes(feature as AiFeature)) return null;
    return {
      userId,
      feature: feature as AiFeature,
      dailyKey,
      monthlyKey,
      staff: staffFlag === "1",
    };
  } catch {
    return null;
  }
}

function getPeriodKeys(now: Date): { dateStr: string; dailyKey: string; monthlyKey: string; resetAt: Date } {
  const dateStr = toVnDateKey(now);
  const dailyKey = `D:${dateStr}`;
  const monthlyKey = `M:${dateStr.slice(0, 7)}`;
  const resetAt = vnDayStartUtc(addDays(dateStr, 1));
  return { dateStr, dailyKey, monthlyKey, resetAt };
}

async function ensureCounterExists(
  userId: string,
  feature: AiFeature,
  periodKey: string
): Promise<void> {
  try {
    await AiQuotaCounterModel.updateOne(
      { userId, feature, periodKey },
      { $setOnInsert: { used: 0, reserved: 0 } },
      { upsert: true }
    );
  } catch (error: unknown) {
    const code = (error as { code?: number })?.code;
    if (code !== 11000) throw error;
  }
}

export class DefaultTierResolver implements QuotaTierResolver {
  async resolve(userId: string): Promise<QuotaTier> {
    const [user, settings] = await Promise.all([
      UserModel.findById(userId)
        .select("role accountTier proExpiresAt proTrialEndsAt")
        .lean(),
      getAiSettings(),
    ]);

    if (!user) {
      throw new NotFoundError("Người dùng không tồn tại.");
    }

    if ((user.role === "teacher" || user.role === "admin") && settings.quotas.staff.unlimited) {
      return "STAFF";
    }

    if (!env.ENABLE_PREMIUM_TIERS) {
      return "PRO";
    }

    const tierCandidate =
      user.role === "teacher" || user.role === "admin"
        ? {
            role: "student",
            accountTier: user.accountTier,
            proExpiresAt: (user as { proExpiresAt?: Date | string | null }).proExpiresAt,
            proTrialEndsAt: (user as { proTrialEndsAt?: Date | string | null }).proTrialEndsAt,
          }
        : (user as {
            role?: string;
            accountTier?: string;
            proExpiresAt?: Date | string | null;
            proTrialEndsAt?: Date | string | null;
          });

    return hasProAccess(tierCandidate) ? "PRO" : "FREE";
  }
}

export class AiQuotaService {
  constructor(private readonly tiers: QuotaTierResolver = new DefaultTierResolver()) {}

  async reserve(
    userId: string,
    feature: AiFeature,
    now: Date = new Date()
  ): Promise<{ reservationId: string }> {
    const [tier, settings] = await Promise.all([this.tiers.resolve(userId), getAiSettings()]);
    const { dateStr, dailyKey, monthlyKey } = getPeriodKeys(now);

    if (tier === "STAFF") {
      return {
        reservationId: encodeReservation({
          userId,
          feature,
          dailyKey,
          monthlyKey,
          staff: true,
        }),
      };
    }

    if (tier === "FREE") {
      if (feature === "writing_feedback" && settings.freeTierPolicy.writingAccess === "pro_only") {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Tính năng AI Writing chỉ dành cho tài khoản PRO."
        );
      }
      if (feature === "speaking_feedback" && settings.freeTierPolicy.speakingAccess === "pro_only") {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Tính năng AI Speaking chỉ dành cho tài khoản PRO."
        );
      }

      if (settings.monthlyBudgetUsd !== undefined && settings.monthlyBudgetUsd > 0) {
        const monthStart = vnDayStartUtc(`${dateStr.slice(0, 7)}-01`);
        const agg = await AiUsageLogModel.aggregate<{ totalCostUsd: number }>([
          { $match: { createdAt: { $gte: monthStart } } },
          { $group: { _id: null, totalCostUsd: { $sum: "$costUsd" } } },
        ]);
        const currentMonthSpend = agg[0]?.totalCostUsd ?? 0;
        if (currentMonthSpend >= settings.monthlyBudgetUsd) {
          throw new TooManyRequestsError(
            "AI_QUOTA_EXCEEDED",
            "Hệ thống tạm hết hạn mức AI tháng này."
          );
        }
      }
    }

    const limits = settings.quotas[tier][feature];

    // Step 1: Daily atomic reservation
    await ensureCounterExists(userId, feature, dailyKey);
    const dailyReserved = await AiQuotaCounterModel.findOneAndUpdate(
      {
        userId,
        feature,
        periodKey: dailyKey,
        $expr: { $lt: [{ $add: ["$used", "$reserved"] }, limits.daily] },
      },
      { $inc: { reserved: 1 } },
      { returnDocument: "after" }
    );

    if (!dailyReserved) {
      throw new TooManyRequestsError(
        "AI_QUOTA_EXCEEDED",
        "Bạn đã hết lượt sử dụng tính năng AI này trong ngày."
      );
    }

    // Step 2: Monthly atomic reservation (roll back daily on failure)
    try {
      await ensureCounterExists(userId, feature, monthlyKey);
      const monthlyReserved = await AiQuotaCounterModel.findOneAndUpdate(
        {
          userId,
          feature,
          periodKey: monthlyKey,
          $expr: { $lt: [{ $add: ["$used", "$reserved"] }, limits.monthly] },
        },
        { $inc: { reserved: 1 } },
        { returnDocument: "after" }
      );

      if (!monthlyReserved) {
        await AiQuotaCounterModel.updateOne(
          { userId, feature, periodKey: dailyKey, reserved: { $gt: 0 } },
          { $inc: { reserved: -1 } }
        );
        throw new TooManyRequestsError(
          "AI_QUOTA_EXCEEDED",
          "Bạn đã hết lượt sử dụng tính năng AI này trong tháng."
        );
      }
    } catch (error: unknown) {
      if (!(error instanceof TooManyRequestsError)) {
        await AiQuotaCounterModel.updateOne(
          { userId, feature, periodKey: dailyKey, reserved: { $gt: 0 } },
          { $inc: { reserved: -1 } }
        );
      }
      throw error;
    }

    return {
      reservationId: encodeReservation({
        userId,
        feature,
        dailyKey,
        monthlyKey,
        staff: false,
      }),
    };
  }

  async commit(reservationId: string): Promise<void> {
    const parsed = decodeReservation(reservationId);
    if (!parsed || parsed.staff) return;

    await Promise.all([
      AiQuotaCounterModel.updateOne(
        { userId: parsed.userId, feature: parsed.feature, periodKey: parsed.dailyKey, reserved: { $gt: 0 } },
        { $inc: { reserved: -1, used: 1 } }
      ),
      AiQuotaCounterModel.updateOne(
        { userId: parsed.userId, feature: parsed.feature, periodKey: parsed.monthlyKey, reserved: { $gt: 0 } },
        { $inc: { reserved: -1, used: 1 } }
      ),
    ]);
  }

  async release(reservationId: string): Promise<void> {
    const parsed = decodeReservation(reservationId);
    if (!parsed || parsed.staff) return;

    await Promise.all([
      AiQuotaCounterModel.updateOne(
        { userId: parsed.userId, feature: parsed.feature, periodKey: parsed.dailyKey, reserved: { $gt: 0 } },
        { $inc: { reserved: -1 } }
      ),
      AiQuotaCounterModel.updateOne(
        { userId: parsed.userId, feature: parsed.feature, periodKey: parsed.monthlyKey, reserved: { $gt: 0 } },
        { $inc: { reserved: -1 } }
      ),
    ]);
  }

  async getUsage(
    userId: string,
    now: Date = new Date()
  ): Promise<{ items: Record<AiFeature, FeatureQuotaUsage> }> {
    const [tier, settings] = await Promise.all([this.tiers.resolve(userId), getAiSettings()]);
    const { dailyKey, monthlyKey, resetAt } = getPeriodKeys(now);

    const counters = await AiQuotaCounterModel.find({
      userId,
      periodKey: { $in: [dailyKey, monthlyKey] },
    }).lean();

    const counterMap = new Map<string, { used: number; reserved: number }>();
    for (const c of counters) {
      counterMap.set(`${c.feature}:${c.periodKey}`, {
        used: c.used ?? 0,
        reserved: c.reserved ?? 0,
      });
    }

    const items = {} as Record<AiFeature, FeatureQuotaUsage>;
    for (const feature of AI_FEATURES) {
      const d = counterMap.get(`${feature}:${dailyKey}`);
      const m = counterMap.get(`${feature}:${monthlyKey}`);
      const dailyUsed = (d?.used ?? 0) + (d?.reserved ?? 0);
      const monthlyUsed = (m?.used ?? 0) + (m?.reserved ?? 0);

      items[feature] = {
        tier,
        daily: {
          used: dailyUsed,
          limit: tier === "STAFF" ? null : settings.quotas[tier][feature].daily,
        },
        monthly: {
          used: monthlyUsed,
          limit: tier === "STAFF" ? null : settings.quotas[tier][feature].monthly,
        },
        resetAt,
      };
    }

    return { items };
  }
}

export const aiQuotaService = new AiQuotaService();
