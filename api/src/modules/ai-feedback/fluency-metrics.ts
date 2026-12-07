import {
  alignSentencesToSpeech,
  type SpeechActivityRegion,
  type TranscriptSegment,
} from "../ai-gateway/stt.adapter.js";

export { alignSentencesToSpeech };

export interface FluencyLongPause {
  start: number;
  end: number;
  durationSec: number;
}

export interface FluencyMetrics {
  wpm: number;
  speakingSec: number;
  wordCount: number;
  longPauses: FluencyLongPause[];
  fillers: {
    total: number;
    byWord: Record<string, number>;
  };
  fillersPerMinute: number;
}

export const LONG_PAUSE_THRESHOLD_SEC = 2.0;

function mergeTimeRegions(
  regions: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  const valid = regions
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start && r.start >= 0)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return [];

  const merged: Array<{ start: number; end: number }> = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = valid[i];
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function countTranscriptWords(transcriptText: string): number {
  const trimmed = transcriptText.trim();
  if (!trimmed) return 0;
  const matches = trimmed.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu);
  return matches ? matches.length : 0;
}

function countFillers(transcriptText: string): { total: number; byWord: Record<string, number> } {
  const byWord: Record<string, number> = {};
  let total = 0;

  const increment = (word: string) => {
    const normalized = word.toLowerCase().trim().replace(/\s+/g, " ");
    if (!normalized) return;
    byWord[normalized] = (byWord[normalized] ?? 0) + 1;
    total += 1;
  };

  const singleOrPhraseRegex = /\b(um+|uh+|erm+|er|ah+|hmm+|you know|i mean|sort of|kind of)\b/gi;
  for (const match of transcriptText.matchAll(singleOrPhraseRegex)) {
    if (match[1]) increment(match[1]);
  }

  // Contextual ", like ," / "... like ..." / "— like —"
  const contextualLikeRegex = /(?:[,;—]|\.\.\.)\s*(like)(?=\s*(?:[,;—]|\.\.\.))/gi;
  for (const match of transcriptText.matchAll(contextualLikeRegex)) {
    if (match[1]) increment(match[1]);
  }

  return { total, byWord };
}

export function computeFluencyMetrics(
  transcriptText: string,
  segments: TranscriptSegment[] = [],
  speechActivity: SpeechActivityRegion[] = [],
  durationSec = 0
): FluencyMetrics {
  const wordCount = countTranscriptWords(transcriptText);
  const mergedActivity = mergeTimeRegions(speechActivity);
  const mergedSegments = mergeTimeRegions(segments);

  const timeline = mergedActivity.length > 0 ? mergedActivity : mergedSegments;

  let speakingSec = 0;
  if (timeline.length > 0) {
    speakingSec = timeline.reduce((sum, r) => sum + (r.end - r.start), 0);
  } else if (Number.isFinite(durationSec) && durationSec > 0) {
    speakingSec = durationSec;
  }
  speakingSec = Number(speakingSec.toFixed(2));

  const wpm = speakingSec > 0 && wordCount > 0 ? Math.round(wordCount / (speakingSec / 60)) : 0;

  const longPauses: FluencyLongPause[] = [];
  for (let i = 1; i < timeline.length; i++) {
    const prev = timeline[i - 1];
    const curr = timeline[i];
    const gap = curr.start - prev.end;
    if (gap >= LONG_PAUSE_THRESHOLD_SEC - 1e-9) {
      longPauses.push({
        start: Number(prev.end.toFixed(3)),
        end: Number(curr.start.toFixed(3)),
        durationSec: Number(gap.toFixed(3)),
      });
    }
  }

  const fillers = countFillers(transcriptText);
  const fillersPerMinute =
    speakingSec > 0 && fillers.total > 0
      ? Number((fillers.total / (speakingSec / 60)).toFixed(2))
      : 0;

  return {
    wpm,
    speakingSec,
    wordCount,
    longPauses,
    fillers,
    fillersPerMinute,
  };
}
