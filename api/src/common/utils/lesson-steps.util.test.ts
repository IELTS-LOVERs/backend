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
});
