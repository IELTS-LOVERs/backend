import mongoose from "mongoose";
import { computeLessonSteps, hasListeningAudio, type ComputeLessonStepsExamInput, type ComputeLessonStepsContext } from "../../common/utils/lesson-steps.util.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { MediaModel } from "../media/media.model.js";

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

export async function resolveLessonSteps(exam: ComputeLessonStepsExamInput, context: ComputeLessonStepsContext) {
  if (exam.kind === "practice" && exam.lessonContent?.dictation?.segments?.length && !hasListeningAudio(exam)) {
    const mediaIds = (exam.sections ?? [])
      .filter((section) => section.skill === "listening")
      .flatMap((section) => section.mediaIds ?? [])
      .filter((item) => !(item && typeof item === "object" && "type" in item))
      .map(extractMediaId)
      .filter((id) => /^[a-fA-F0-9]{24}$/.test(id));
    if (
      mediaIds.length &&
      isModelMethodAvailable(MediaModel.exists) &&
      (await MediaModel.exists({ _id: { $in: mediaIds }, type: "audio" }))
    ) {
      return computeLessonSteps(exam, { ...context, hasSectionAudio: true });
    }
  }
  return computeLessonSteps(exam, context);
}
