import { z } from "zod";
import { AI_FEATURES } from "./ai-settings.model.js";

const objectIdSchema = z.string().regex(/^[0-9a-fA-F]{24}$/, "Mã ID không hợp lệ.");

const FeatureQuotaInputSchema = z.object({
  daily: z.number().int().min(0).max(10_000),
  monthly: z.number().int().min(0).max(100_000),
});

const TierQuotasInputSchema = z.object({
  writing_feedback: FeatureQuotaInputSchema.optional(),
  speaking_feedback: FeatureQuotaInputSchema.optional(),
  dictionary_ai: FeatureQuotaInputSchema.optional(),
  exam_import: FeatureQuotaInputSchema.optional(),
});

export const AiJobParamsSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

export const UpdateAiSettingsSchema = z.object({
  body: z.object({
    models: z
      .object({
        text: z.string().trim().min(1).max(120).optional(),
        vision: z.string().trim().min(1).max(120).optional(),
        audio: z.string().trim().min(1).max(120).optional(),
        audioFallback: z.string().trim().min(1).max(120).optional(),
        stt: z.string().trim().min(1).max(120).optional(),
        sttFallback: z.string().trim().min(1).max(120).optional(),
      })
      .optional(),
    quotas: z
      .object({
        FREE: TierQuotasInputSchema.optional(),
        PRO: TierQuotasInputSchema.optional(),
        staff: z
          .object({
            unlimited: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    guidelines: z
      .object({
        writing_feedback: z
          .object({
            text: z.string().max(20_000),
          })
          .optional(),
        speaking_feedback: z
          .object({
            text: z.string().max(20_000),
          })
          .optional(),
      })
      .optional(),
    featureToggles: z
      .object({
        writing_feedback: z.boolean().optional(),
        speaking_feedback: z.boolean().optional(),
        dictionary_ai: z.boolean().optional(),
        exam_import: z.boolean().optional(),
      })
      .optional(),
    freeTierPolicy: z
      .object({
        writingAccess: z.enum(["pro_only", "limited_free"]).optional(),
        speakingAccess: z.enum(["pro_only", "limited_free"]).optional(),
      })
      .optional(),
    monthlyBudgetUsd: z.number().min(0).max(100_000).nullable().optional(),
  }),
});

export const GetAiUsageSchema = z.object({
  query: z.object({
    from: z.iso.date(),
    to: z.iso.date(),
    feature: z.enum(AI_FEATURES).optional(),
    groupBy: z.enum(["day", "feature", "user"]).default("day"),
  }),
});

export type UpdateAiSettingsInput = z.infer<typeof UpdateAiSettingsSchema>["body"];
export type GetAiUsageQuery = z.infer<typeof GetAiUsageSchema>["query"];
