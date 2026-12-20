import { z } from "zod";
import { ServiceUnavailableError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { getAiSettings, type AiFeature } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";
import {
  openRouterClient,
  type OpenRouterClient,
  type OpenRouterContentPart,
  type OpenRouterMessage,
  type OpenRouterUsage,
} from "./openrouter.client.js";

export function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenced) {
    return fenced[1].trim();
  }
  return trimmed;
}

function parseAndValidate<TOutput>(
  rawContent: string,
  schema: z.ZodType<TOutput>
): { ok: true; data: TOutput } | { ok: false; summary: string } {
  const cleaned = stripJsonCodeFences(rawContent);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned);
  } catch (error: unknown) {
    return {
      ok: false,
      summary: `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    const summary = validated.error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, summary };
  }

  return { ok: true, data: validated.data };
}

async function recordUsageLog(entry: {
  feature: AiFeature;
  jobId?: string;
  userId?: string;
  model: string;
  promptKey: string;
  promptVersion: number;
  inputTokens: number;
  outputTokens: number;
  audioSeconds?: number;
  costUsd: number;
  latencyMs: number;
  status: "ok" | "error";
  errorCode?: string;
}): Promise<void> {
  try {
    await AiUsageLogModel.create(entry);
  } catch {
    // Logging failure must not abort successful AI results when DB write fails
  }
}

export interface ChatJsonOptions<TOutput> {
  client?: OpenRouterClient;
  feature: AiFeature;
  promptKey: string;
  promptVersion: number;
  system: string;
  user: string | OpenRouterContentPart[];
  schema: z.ZodType<TOutput>;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  userId?: string;
  jobId?: string;
  audioSeconds?: number;
}

export interface ChatJsonResult<TOutput> {
  data: TOutput;
  model: string;
  usage: OpenRouterUsage;
  latencyMs: number;
  repairsUsed: 0 | 1;
}

export async function chatJson<TOutput>(
  options: ChatJsonOptions<TOutput>
): Promise<ChatJsonResult<TOutput>> {
  const client = options.client ?? openRouterClient;
  const settings = await getAiSettings();
  const model = options.model ?? settings.models.text ?? env.AI_MODEL_TEXT;
  const messages: OpenRouterMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];

  const pass1 = await client.chatCompletion(
    {
      model,
      messages,
      response_format: { type: "json_object" },
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens,
    },
    { feature: options.feature }
  );

  const check1 = parseAndValidate(pass1.content, options.schema);
  if (check1.ok) {
    await recordUsageLog({
      feature: options.feature,
      jobId: options.jobId,
      userId: options.userId,
      model: pass1.model,
      promptKey: options.promptKey,
      promptVersion: options.promptVersion,
      inputTokens: pass1.usage.promptTokens,
      outputTokens: pass1.usage.completionTokens,
      audioSeconds: options.audioSeconds,
      costUsd: pass1.usage.costUsd,
      latencyMs: pass1.latencyMs,
      status: "ok",
    });
    return {
      data: check1.data,
      model: pass1.model,
      usage: pass1.usage,
      latencyMs: pass1.latencyMs,
      repairsUsed: 0,
    };
  }

  // Pass 2: single repair attempt with compact Zod/JSON error summary
  logger.warn("ai.json.invalid_pass1", {
    feature: options.feature,
    promptKey: options.promptKey,
    model: pass1.model,
    outputTokens: pass1.usage.completionTokens,
    reason: check1.summary,
  });
  const repairMessages: OpenRouterMessage[] = [
    ...messages,
    { role: "assistant", content: pass1.content.slice(0, 12_000) },
    {
      role: "user",
      content: `Trả lại duy nhất một JSON hợp lệ đúng schema. Lỗi cần sửa: ${check1.summary}`,
    },
  ];

  const pass2 = await client.chatCompletion(
    {
      model,
      messages: repairMessages,
      response_format: { type: "json_object" },
      temperature: 0.1,
      max_tokens: options.maxTokens,
    },
    { feature: options.feature }
  );

  const totalUsage: OpenRouterUsage = {
    promptTokens: pass1.usage.promptTokens + pass2.usage.promptTokens,
    completionTokens: pass1.usage.completionTokens + pass2.usage.completionTokens,
    costUsd: pass1.usage.costUsd + pass2.usage.costUsd,
  };
  const totalLatencyMs = pass1.latencyMs + pass2.latencyMs;

  const check2 = parseAndValidate(pass2.content, options.schema);
  if (check2.ok) {
    await recordUsageLog({
      feature: options.feature,
      jobId: options.jobId,
      userId: options.userId,
      model: pass2.model,
      promptKey: options.promptKey,
      promptVersion: options.promptVersion,
      inputTokens: totalUsage.promptTokens,
      outputTokens: totalUsage.completionTokens,
      audioSeconds: options.audioSeconds,
      costUsd: totalUsage.costUsd,
      latencyMs: totalLatencyMs,
      status: "ok",
    });
    return {
      data: check2.data,
      model: pass2.model,
      usage: totalUsage,
      latencyMs: totalLatencyMs,
      repairsUsed: 1,
    };
  }

  logger.warn("ai.json.invalid_pass2", {
    feature: options.feature,
    promptKey: options.promptKey,
    model: pass2.model,
    outputTokens: pass2.usage.completionTokens,
    reason: check2.summary,
  });

  await recordUsageLog({
    feature: options.feature,
    jobId: options.jobId,
    userId: options.userId,
    model: pass2.model,
    promptKey: options.promptKey,
    promptVersion: options.promptVersion,
    inputTokens: totalUsage.promptTokens,
    outputTokens: totalUsage.completionTokens,
    audioSeconds: options.audioSeconds,
    costUsd: totalUsage.costUsd,
    latencyMs: totalLatencyMs,
    status: "error",
    errorCode: "AI_INVALID_RESPONSE",
  });

  throw new ServiceUnavailableError(
    "AI_INVALID_RESPONSE",
    "AI trả về dữ liệu không đúng định dạng."
  );
}

export async function visionJson<TOutput>(
  options: ChatJsonOptions<TOutput>
): Promise<ChatJsonResult<TOutput>> {
  const settings = await getAiSettings();
  return chatJson({
    ...options,
    model: options.model ?? settings.models.vision ?? env.AI_MODEL_VISION,
  });
}
