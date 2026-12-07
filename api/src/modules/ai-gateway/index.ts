export {
  AI_FEATURES,
  AiSettingsModel,
  buildDefaultAiSettings,
  ensureDefaultAiSettings,
  getAiSettings,
  type AiFeature,
  type FreeTierAccessMode,
  type IAiGuidelineEntry,
  type IAiSettings,
  type IFeatureQuotaLimit,
} from "./ai-settings.model.js";

export {
  AI_JOB_STATUSES,
  AI_JOB_TYPES,
  AiJobModel,
  type AiJobStatus,
  type AiJobType,
  type IAiJob,
  type IAiJobError,
  type IAiJobResultRef,
  type IAiJobTargetRef,
} from "./ai-job.model.js";

export { AiUsageLogModel, type IAiUsageLog } from "./ai-usage-log.model.js";
export { AiQuotaCounterModel, type IAiQuotaCounter } from "./ai-quota-counter.model.js";

export {
  AiProviderError,
  OpenRouterClient,
  openRouterClient,
  type OpenRouterChatRequest,
  type OpenRouterChatResult,
  type OpenRouterContentPart,
  type OpenRouterMessage,
  type OpenRouterUsage,
} from "./openrouter.client.js";

export {
  PROMPT_REGISTRY,
  getPrompt,
  WritingFeedbackOutputSchema,
  WritingFeedbackV2OutputSchema,
  SpeakingAudioProsodyOutputSchema,
  SpeakingFeedbackOutputSchema,
  DictionaryPhraseOutputSchema,
  ImportStructureOutputSchema,
  type PromptDefinition,
  type PromptKey,
  type WritingFeedbackOutput,
  type WritingFeedbackV2Input,
  type WritingFeedbackV2Output,
  type SpeakingAudioProsodyOutput,
  type SpeakingFeedbackOutput,
  type DictionaryPhraseOutput,
  type ImportStructureOutput,
} from "./prompt-registry.js";

export {
  chatJson,
  stripJsonCodeFences,
  visionJson,
  type ChatJsonOptions,
  type ChatJsonResult,
} from "./ai-json.js";

export {
  ALLOWED_AUDIO_FORMATS,
  MAX_STT_AUDIO_BYTES,
  alignSentencesToSpeech,
  analyzeAudioProsody,
  normalizeAudioFormat,
  transcribe,
  type AnalyzeAudioProsodyInput,
  type AudioFormat,
  type AudioProsodyResult,
  type SpeechActivityRegion,
  type TranscriptSegment,
} from "./stt.adapter.js";

export {
  AiQuotaService,
  DefaultTierResolver,
  aiQuotaService,
  type FeatureQuotaUsage,
  type QuotaTier,
  type QuotaTierResolver,
} from "./ai-quota.service.js";

export {
  AiJobWorker,
  DEFAULT_JOB_LOCK_MS,
  DEFAULT_POLL_INTERVAL_MS,
  defaultAiJobWorker,
  type AiJobHandler,
  type AiJobHandlerResult,
} from "./ai-job.worker.js";

export {
  cancelAiJob,
  enqueueAiJob,
  getAiHealth,
  getAiJobForUser,
  getSettings,
  getUsageReport,
  serializeAiJob,
  updateSettings,
  type AiUsageReportRow,
  type SerializedAiJob,
} from "./ai-gateway.service.js";

export { adminAiRoutes, aiJobRoutes, aiQuotaRoutes } from "./ai-gateway.routes.js";
