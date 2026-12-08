import { describe, expect, it } from "vitest";
import cases from "./lesson-steps.cases.json" with { type: "json" };
import {
  computeLessonSteps,
  type ComputeLessonStepsContext,
  type ComputeLessonStepsExamInput,
  type LessonStepKey,
} from "./lesson-steps.util.js";

interface LessonStepsCase {
  name: string;
  exam: ComputeLessonStepsExamInput;
  ctx: ComputeLessonStepsContext;
  expected: LessonStepKey[];
}

describe("computeLessonSteps", () => {
  for (const testCase of cases as LessonStepsCase[]) {
    it(testCase.name, () => {
      expect(computeLessonSteps(testCase.exam, testCase.ctx)).toEqual(testCase.expected);
    });
  }

  it("skips pre_vocabulary, dictation, and post_vocabulary for FREE users while keeping attempt and resources", () => {
    const listeningExam: ComputeLessonStepsExamInput = {
      kind: "practice",
      listeningAudioMediaId: "66e8641c262f3b9200000001",
      sections: [{ skill: "listening", mediaIds: [] }],
      postSubmissionResources: { solutionVideoUrl: "https://youtube.com/watch?v=abc" },
      lessonContent: {
        preVocabulary: { cards: [{ word: "lecture", meaning: "bài giảng" }] },
        dictation: { segments: [{ order: 1 }] },
        postVocabulary: {
          imageMatching: { showWordBank: false, items: [{ acceptedAnswers: ["lecture"] }] },
        },
      },
      practiceFlow: { swapStep3And4: true },
    };

    expect(
      computeLessonSteps(listeningExam, { hasExplanations: true, isProUser: false })
    ).toEqual(["attempt", "resources"]);

    expect(
      computeLessonSteps(listeningExam, { hasExplanations: false, isProUser: false })
    ).toEqual(["attempt", "resources"]);

    expect(
      computeLessonSteps(listeningExam, { hasExplanations: true, isProUser: true })
    ).toEqual(["pre_vocabulary", "attempt", "resources", "dictation", "post_vocabulary"]);
  });
});
