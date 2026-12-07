import { BadRequestError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { chatJson } from "./ai-json.js";
import { getAiSettings } from "./ai-settings.model.js";
import { AiProviderError, type OpenRouterClient } from "./openrouter.client.js";
import { getPrompt, type StructuredAudioIssue } from "./prompt-registry.js";

export type { StructuredAudioIssue };

export const ALLOWED_AUDIO_FORMATS = ["webm", "ogg", "mp4", "wav", "mp3"] as const;
export type AudioFormat = (typeof ALLOWED_AUDIO_FORMATS)[number];

export const MAX_STT_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB

export interface SpeechActivityRegion {
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface AudioProsodyResult {
  transcript: {
    text: string;
    segments: TranscriptSegment[];
    hasNativeTimestamps: boolean;
  };
  pronunciationBand: number;
  prosody: {
    intonationVi: string;
    stressVi: string;
    endingSoundsVi: string;
    rhythmVi: string;
    overallPronunciationVi: string;
    audioIssues: Array<StructuredAudioIssue | string>;
  };
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  };
}

export interface AnalyzeAudioProsodyInput {
  audioBuffer: Buffer;
  mimeType: string;
  promptText?: string;
  part?: number;
  speechActivity?: SpeechActivityRegion[];
  userId?: string;
  jobId?: string;
}

export function normalizeAudioFormat(mimeTypeOrFormat: string): AudioFormat {
  const normalized = mimeTypeOrFormat.toLowerCase().split(";")[0].trim();
  const mapping: Record<string, AudioFormat> = {
    "audio/webm": "webm",
    webm: "webm",
    "audio/ogg": "ogg",
    "application/ogg": "ogg",
    ogg: "ogg",
    "audio/mp4": "mp4",
    "audio/m4a": "mp4",
    "audio/x-m4a": "mp4",
    mp4: "mp4",
    m4a: "mp4",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    wav: "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    mp3: "mp3",
  };

  const format = mapping[normalized];
  if (!format) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Định dạng file âm thanh không được hỗ trợ."
    );
  }
  return format;
}

function splitIntoSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const matches = trimmed.match(/[^.!?]+[.!?]*/g);
  if (!matches) return [trimmed];
  return matches.map((s) => s.trim()).filter((s) => s.length > 0);
}

function mapVoicedOffsetToTimestamp(
  voicedOffset: number,
  regions: Array<{ start: number; end: number; duration: number }>
): number {
  let remaining = Math.max(0, voicedOffset);
  for (const region of regions) {
    if (remaining <= region.duration) {
      return Number((region.start + remaining).toFixed(3));
    }
    remaining -= region.duration;
  }
  const last = regions[regions.length - 1];
  return Number(last.end.toFixed(3));
}

export function alignSentencesToSpeech(
  text: string,
  speechActivity: SpeechActivityRegion[]
): TranscriptSegment[] {
  const sentences = splitIntoSentences(text);
  if (sentences.length === 0) return [];

  const validRegions = speechActivity
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start)
    .map((r) => ({ start: r.start, end: r.end, duration: r.end - r.start }));

  const totalChars = sentences.reduce((sum, s) => sum + s.length, 0);

  if (validRegions.length === 0) {
    // Deterministic synthetic timeline (3s per sentence) when client VAD is absent
    let cursor = 0;
    return sentences.map((sentence) => {
      const duration = Math.max(1.5, Number(((sentence.length / Math.max(1, totalChars)) * sentences.length * 3).toFixed(3)));
      const seg = { start: Number(cursor.toFixed(3)), end: Number((cursor + duration).toFixed(3)), text: sentence };
      cursor += duration;
      return seg;
    });
  }

  const totalVoicedDuration = validRegions.reduce((sum, r) => sum + r.duration, 0);
  let charCursor = 0;

  return sentences.map((sentence) => {
    const startVoiced = (charCursor / totalChars) * totalVoicedDuration;
    charCursor += sentence.length;
    const endVoiced = (charCursor / totalChars) * totalVoicedDuration;

    return {
      start: mapVoicedOffsetToTimestamp(startVoiced, validRegions),
      end: mapVoicedOffsetToTimestamp(endVoiced, validRegions),
      text: sentence,
    };
  });
}

function hasValidMonotonicSegments(segments: TranscriptSegment[]): boolean {
  if (!segments || segments.length === 0) return false;
  let prevStart = -1;
  for (const seg of segments) {
    if (!seg.text.trim()) return false;
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) return false;
    if (seg.start < 0 || seg.end < seg.start) return false;
    if (seg.start < prevStart) return false;
    prevStart = seg.start;
  }
  return true;
}

export async function analyzeAudioProsody(
  input: AnalyzeAudioProsodyInput,
  deps?: { client?: OpenRouterClient }
): Promise<AudioProsodyResult> {
  if (!input.audioBuffer || input.audioBuffer.length === 0) {
    throw new BadRequestError("RECORDING_INVALID", "File âm thanh trống.");
  }
  if (input.audioBuffer.length > MAX_STT_AUDIO_BYTES) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "File âm thanh vượt quá giới hạn 25MB."
    );
  }

  const format = normalizeAudioFormat(input.mimeType);
  const base64Audio = input.audioBuffer.toString("base64");
  const settings = await getAiSettings();
  const prompt = getPrompt("speaking.audio-prosody.v1");

  const runWithModel = (model: string) =>
    chatJson({
      client: deps?.client,
      feature: "speaking_feedback",
      promptKey: prompt.key,
      promptVersion: prompt.version,
      model,
      system: prompt.system(settings),
      user: [
        { type: "text", text: prompt.user({ promptText: input.promptText, part: input.part }) },
        { type: "input_audio", input_audio: { data: base64Audio, format } },
      ],
      schema: prompt.schema,
      maxTokens: prompt.maxTokens,
      userId: input.userId,
      jobId: input.jobId,
    });

  const primaryModel = settings.models.audio ?? env.AI_MODEL_AUDIO;
  let result;
  try {
    result = await runWithModel(primaryModel);
  } catch (error: unknown) {
    const fallbackModel = settings.models.audioFallback;
    if (
      error instanceof AiProviderError &&
      error.upstreamStatus === 400 &&
      fallbackModel &&
      fallbackModel !== primaryModel
    ) {
      result = await runWithModel(fallbackModel);
    } else {
      throw error;
    }
  }

  const rawSegments = result.data.transcript.segments ?? [];
  const nativeValid =
    result.data.transcript.hasNativeTimestamps !== false &&
    hasValidMonotonicSegments(rawSegments);
  const segments = nativeValid
    ? rawSegments
    : alignSentencesToSpeech(result.data.transcript.text, input.speechActivity ?? []);

  return {
    transcript: {
      text: result.data.transcript.text,
      segments,
      hasNativeTimestamps: nativeValid,
    },
    pronunciationBand: result.data.pronunciationBand,
    prosody: result.data.prosody,
    model: result.model,
    usage: {
      inputTokens: result.usage.promptTokens,
      outputTokens: result.usage.completionTokens,
      costUsd: result.usage.costUsd,
    },
  };
}

export async function transcribe(
  input: AnalyzeAudioProsodyInput,
  deps?: { client?: OpenRouterClient }
): Promise<{ text: string; segments: TranscriptSegment[]; hasNativeTimestamps: boolean }> {
  const analysis = await analyzeAudioProsody(input, deps);
  return analysis.transcript;
}
