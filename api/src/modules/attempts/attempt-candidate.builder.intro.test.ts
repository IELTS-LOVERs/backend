import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import type { IExam } from "../exams/exam.model.js";
import { buildCandidateExam } from "./attempt-candidate.builder.js";

function makeListeningExam(kind: "practice" | "mock"): IExam {
  return {
    _id: new mongoose.Types.ObjectId(),
    title: `${kind} listening exam`,
    kind,
    scoringMode: kind === "practice" ? "raw" : "band",
    practiceFlow: {
      swapStep3And4: false,
      listeningIntroEndSeconds: 18.5,
    },
    sections: [
      {
        _id: new mongoose.Types.ObjectId(),
        skill: "listening",
        part: 1,
        title: "Part 1",
        audioIntroEndSeconds: 12.25,
        mediaIds: [],
        questionGroups: [],
      },
    ],
  } as unknown as IExam;
}

describe("buildCandidateExam intro timing visibility", () => {
  it("exposes audioIntroEndSeconds and listeningIntroEndSeconds for practice exams", () => {
    const candidate = buildCandidateExam(makeListeningExam("practice"), new Map());

    expect(candidate.listeningIntroEndSeconds).toBe(18.5);
    expect(candidate.sections[0]?.audioIntroEndSeconds).toBe(12.25);
  });

  it("omits audioIntroEndSeconds and listeningIntroEndSeconds for mock exams", () => {
    const candidate = buildCandidateExam(makeListeningExam("mock"), new Map());

    expect(candidate.listeningIntroEndSeconds).toBeUndefined();
    expect("listeningIntroEndSeconds" in candidate).toBe(false);
    expect(candidate.sections[0]?.audioIntroEndSeconds).toBeUndefined();
    expect("audioIntroEndSeconds" in candidate.sections[0]!).toBe(false);
  });
});
