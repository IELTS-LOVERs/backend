export type LessonStepKey =
  | "pre_vocabulary"
  | "attempt"
  | "dictation"
  | "resources"
  | "post_vocabulary";

export interface ComputeLessonStepsExamInput {
  kind?: string | null;
  listeningAudioMediaId?: unknown;
  sections?: Array<{
    skill?: string | null;
    mediaIds?: unknown[] | null;
    media?: Array<{ type?: string }> | null;
    audioMediaId?: unknown;
  }> | null;
  lessonContent?: {
    preVocabulary?: {
      introDoc?: unknown;
      introText?: string | null;
      introImageMediaId?: unknown;
      cards?: unknown[] | null;
      warmupGroups?: unknown[] | null;
    } | null;
    dictation?: {
      segments?: unknown[] | null;
    } | null;
    postVocabulary?: {
      imageMatching?: {
        items?: unknown[] | null;
      } | null;
      miniReading?: {
        questionGroups?: unknown[] | null;
      } | null;
      exerciseGroups?: unknown[] | null;
      summaryWriting?: {
        promptText?: string | null;
        promptDoc?: unknown;
        outlineHints?: unknown[] | null;
        targetCardIds?: unknown[] | null;
      } | null;
    } | null;
  } | null;
  postSubmissionResources?: {
    solutionVideoUrl?: string | null;
    solutionDocumentUrl?: string | null;
    solutionDocumentMediaId?: unknown;
    solutionNotes?: string | null;
    solutionNotesDoc?: unknown;
    vocabularyItems?: unknown[] | null;
  } | null;
  practiceFlow?: {
    swapStep3And4?: boolean | null;
  } | null;
}

export interface ComputeLessonStepsContext {
  hasExplanations: boolean;
  isProUser?: boolean;
  hasSectionAudio?: boolean;
}

export function hasRichContent(doc: unknown, text?: string | null): boolean {
  if (typeof text === "string" && text.trim().length > 0) {
    return true;
  }
  if (!doc || typeof doc !== "object") {
    return false;
  }

  const stack: unknown[] = [doc];
  const seen = new Set<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (seen.has(current)) continue;
    seen.add(current);

    const node = current as {
      type?: unknown;
      text?: unknown;
      content?: unknown;
    };

    if (typeof node.text === "string" && node.text.trim().length > 0) {
      return true;
    }
    if (node.type === "image") {
      return true;
    }
    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i -= 1) {
        stack.push(node.content[i]);
      }
    }
  }

  return false;
}

export function hasListeningAudio(exam: ComputeLessonStepsExamInput): boolean {
  if (exam.listeningAudioMediaId) return true;
  return (exam.sections ?? []).some(
    (s) =>
      s.skill === "listening" &&
      (Boolean(s.audioMediaId) ||
        (s.media ?? s.mediaIds ?? []).some((item) =>
          typeof item === "object" && item !== null && "type" in item && item.type === "audio"
        ))
  );
}

export function hasAnyResource(
  res: ComputeLessonStepsExamInput["postSubmissionResources"]
): boolean {
  if (!res) return false;
  return Boolean(
    res.solutionVideoUrl?.trim() ||
      res.solutionDocumentUrl?.trim() ||
      res.solutionDocumentMediaId ||
      res.solutionNotes?.trim() ||
      hasRichContent(res.solutionNotesDoc) ||
      (res.vocabularyItems?.length ?? 0) > 0
  );
}

export function computeLessonSteps(
  exam: ComputeLessonStepsExamInput,
  ctx: ComputeLessonStepsContext
): LessonStepKey[] {
  if (exam.kind !== "practice") return ["attempt"];

  const sections = exam.sections ?? [];
  const isListening = sections.some((s) => s.skill === "listening");
  const isReading = sections.some((s) => s.skill === "reading");
  if (!isListening && !isReading) return ["attempt"];

  const lc = exam.lessonContent ?? {};
  const pre = lc.preVocabulary;
  const post = lc.postVocabulary;

  const has: Record<Exclude<LessonStepKey, "attempt">, boolean> = {
    pre_vocabulary: Boolean(
      pre &&
        ((pre.cards?.length ?? 0) > 0 ||
          hasRichContent(pre.introDoc, pre.introText) ||
          Boolean(pre.introImageMediaId) ||
          (pre.warmupGroups?.length ?? 0) > 0)
    ),
    dictation:
      isListening &&
      (lc.dictation?.segments?.length ?? 0) > 0 &&
      (ctx.hasSectionAudio === true || hasListeningAudio(exam)),
    resources: hasAnyResource(exam.postSubmissionResources) || ctx.hasExplanations,
    post_vocabulary: Boolean(
      post &&
        ((post.imageMatching?.items?.length ?? 0) > 0 ||
          (post.miniReading?.questionGroups?.length ?? 0) > 0 ||
          (post.exerciseGroups?.length ?? 0) > 0 ||
          Boolean(post.summaryWriting))
    ),
  };

  const isProUser = ctx.isProUser ?? true;
  if (!isProUser) {
    return has.resources || has.pre_vocabulary || has.dictation || has.post_vocabulary
      ? ["attempt", "resources"]
      : ["attempt"];
  }

  const tail: LessonStepKey[] = isListening
    ? ["dictation", "resources", "post_vocabulary"]
    : ["resources", "post_vocabulary"];

  if (exam.practiceFlow?.swapStep3And4) {
    [tail[0], tail[1]] = [tail[1], tail[0]];
  }

  return (["pre_vocabulary", "attempt", ...tail] as LessonStepKey[]).filter(
    (k) => k === "attempt" || has[k]
  );
}
