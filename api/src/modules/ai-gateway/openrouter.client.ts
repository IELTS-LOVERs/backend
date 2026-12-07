import { ServiceUnavailableError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { AiSettingsModel, getAiSettings, type AiFeature } from "./ai-settings.model.js";

export type OpenRouterContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } }
  | {
      type: "input_audio";
      input_audio: { data: string; format: "webm" | "ogg" | "mp4" | "wav" | "mp3" };
    };

export interface OpenRouterMessage {
  role: "system" | "user" | "assistant";
  content: string | OpenRouterContentPart[];
}

export interface OpenRouterChatRequest {
  model: string;
  messages: OpenRouterMessage[];
  response_format?: { type: "json_object" } | { type: "json_schema"; json_schema: unknown };
  temperature?: number;
  max_tokens?: number;
}

export interface OpenRouterUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

export interface OpenRouterChatResult {
  content: string;
  model: string;
  usage: OpenRouterUsage;
  latencyMs: number;
}

export class AiProviderError extends ServiceUnavailableError {
  public readonly retryable: boolean;
  public readonly upstreamStatus?: number;

  constructor(
    message: string,
    options: { retryable: boolean; upstreamStatus?: number; details?: unknown }
  ) {
    super("AI_PROVIDER_UNAVAILABLE", message, options.details);
    this.name = "AiProviderError";
    this.retryable = options.retryable;
    this.upstreamStatus = options.upstreamStatus;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function toFiniteUsageNumber(value: unknown): number {
  const num = Number(value ?? 0);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

async function touchSettingsTimestamp(field: "lastOkAt" | "lastErrorAt"): Promise<void> {
  try {
    await AiSettingsModel.updateOne({ _id: "global" }, { $set: { [field]: new Date() } });
  } catch {
    // Health timestamp update must never mask primary AI request outcome
  }
}

export class OpenRouterClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(deps?: {
    fetchFn?: typeof fetch;
    sleepFn?: (ms: number) => Promise<void>;
  }) {
    this.fetchFn = deps?.fetchFn ?? globalThis.fetch;
    this.sleepFn = deps?.sleepFn ?? defaultSleep;
  }

  async chatCompletion(
    request: OpenRouterChatRequest,
    options?: { feature?: AiFeature }
  ): Promise<OpenRouterChatResult> {
    if (!env.AI_FEATURES_ENABLED) {
      throw new ServiceUnavailableError("AI_DISABLED", "Tính năng AI đang tạm tắt.");
    }

    const settings = await getAiSettings();
    if (options?.feature && settings.featureToggles[options.feature] === false) {
      throw new ServiceUnavailableError("AI_DISABLED", "Tính năng AI này đang tạm tắt.");
    }

    const apiKey = env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) {
      throw new ServiceUnavailableError(
        "AI_PROVIDER_UNAVAILABLE",
        "Dịch vụ AI chưa được cấu hình."
      );
    }

    const baseUrl = env.OPENROUTER_BASE_URL.replace(/\/+$/, "");
    const url = `${baseUrl}/chat/completions`;
    const maxRetries = Math.max(0, env.AI_MAX_RETRIES);
    const timeoutMs = env.AI_REQUEST_TIMEOUT_MS;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await this.fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            "HTTP-Referer": env.OPENROUTER_APP_URL,
            "X-Title": env.OPENROUTER_APP_TITLE,
          },
          body: JSON.stringify(request),
          signal: controller.signal,
        });

        const latencyMs = Date.now() - startedAt;

        if (response.ok) {
          const json = (await response.json()) as {
            model?: string;
            choices?: Array<{ message?: { content?: string | null } }>;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              cost?: number;
            };
          };

          const content = json.choices?.[0]?.message?.content ?? "";
          const usage: OpenRouterUsage = {
            promptTokens: toFiniteUsageNumber(json.usage?.prompt_tokens),
            completionTokens: toFiniteUsageNumber(json.usage?.completion_tokens),
            costUsd: toFiniteUsageNumber(json.usage?.cost),
          };

          await touchSettingsTimestamp("lastOkAt");
          logger.info("ai.request", {
            feature: options?.feature ?? "unknown",
            model: json.model ?? request.model,
            status: response.status,
            latencyMs,
            inputTokens: usage.promptTokens,
            outputTokens: usage.completionTokens,
          });

          return {
            content,
            model: json.model ?? request.model,
            usage,
            latencyMs,
          };
        }

        const retryable = isRetryableStatus(response.status);
        logger.warn("ai.request_failed", {
          feature: options?.feature ?? "unknown",
          model: request.model,
          status: response.status,
          retryable,
          attempt,
          latencyMs,
        });

        if (!retryable || attempt >= maxRetries) {
          await touchSettingsTimestamp("lastErrorAt");
          throw new AiProviderError(
            response.status === 402
              ? "Tài khoản OpenRouter đã hết hạn mức tín dụng."
              : "Dịch vụ AI tạm thời không phản hồi.",
            {
              retryable,
              upstreamStatus: response.status,
            }
          );
        }
      } catch (error: unknown) {
        if (error instanceof AiProviderError) {
          throw error;
        }

        const latencyMs = Date.now() - startedAt;
        const isTimeout =
          error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

        logger.warn("ai.request_error", {
          feature: options?.feature ?? "unknown",
          model: request.model,
          isTimeout,
          attempt,
          latencyMs,
          message: error instanceof Error ? error.message : String(error),
        });

        if (attempt >= maxRetries) {
          await touchSettingsTimestamp("lastErrorAt");
          throw new AiProviderError(
            isTimeout
              ? "Yêu cầu AI quá thời gian phản hồi."
              : "Không thể kết nối tới dịch vụ AI.",
            { retryable: true }
          );
        }
      } finally {
        clearTimeout(timer);
      }

      const backoffMs = Math.min(5000, Math.pow(2, attempt) * 400 + Math.floor(Math.random() * 100));
      await this.sleepFn(backoffMs);
    }

    throw new AiProviderError("Dịch vụ AI không khả dụng.", { retryable: true });
  }
}

export const openRouterClient = new OpenRouterClient();
