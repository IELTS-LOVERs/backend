import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import type { IExam } from "../exams/exam.model.js";
import { buildCandidateExam } from "./attempt-candidate.builder.js";

describe("buildCandidateExam security whitelist", () => {
  const questionId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();
  const sectionId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  const mockExam = {
    _id: examId,
    title: "Cambridge 18 Test 1",
    kind: "practice",
    scoringMode: "raw",
    durationMinutes: 40,
    isPremium: true,
    postSubmissionResources: {
      solutionVideoUrl: "https://example.com/solution.mp4",
      solutionDocumentUrl: "https://example.com/guide.pdf",
      solutionNotes: "Private solution notes",
      vocabularyItems: [{ word: "ubiquitous", meaning: "khắp mọi nơi" }],
    },
    sections: [
      {
        _id: sectionId,
        skill: "listening",
        part: 1,
        title: "Part 1",
        instructions: "Listen and answer",
        transcript: "Full secret listening transcript",
        mediaIds: [],
        questionGroups: [
          {
            _id: groupId,
            groupType: "note_completion",
            instructions: "Write ONE WORD ONLY",
            config: {
              maxWords: 1,
              template: "Name: {{1}}",
              sampleAnswer: "Secret sample answer text",
              internalScoringNote: "Should never leak",
            },
            questions: [
              {
                _id: questionId,
                questionNumber: 1,
                prompt: "Candidate name",
                acceptedAnswers: ["Harrison", "HARRISON"],
                explanation: "Mentioned at 00:42",
                points: 1,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ],
  } as unknown as IExam;

  it("strips acceptedAnswers, explanation, transcript, sampleAnswer, postSubmissionResources and unwhitelisted config during live attempt", () => {
    const candidate = buildCandidateExam(mockExam, new Map());
    const rawCandidate = candidate as unknown as Record<string, unknown>;

    expect(rawCandidate.postSubmissionResources).toBeUndefined();

    const section = candidate.sections[0];
    expect(section.transcript).toBeNull();

    const group = section.questionGroups[0];
    expect(group.config.maxWords).toBe(1);
    expect(group.config.template).toBe("Name: {{1}}");
    expect(group.config.sampleAnswer).toBeUndefined();
    expect(group.config.internalScoringNote).toBeUndefined();

    const question = group.questions[0] as unknown as Record<string, unknown>;
    expect(question.id).toBe(questionId.toString());
    expect(question.prompt).toBe("Candidate name");
    expect(question.acceptedAnswers).toBeUndefined();
    expect(question.explanation).toBeUndefined();
  });

  it("reveals transcript and sampleAnswer ONLY when includePostSubmitContent is true, while still stripping acceptedAnswers and explanation", () => {
    const reviewExam = buildCandidateExam(mockExam, new Map(), {
      includePostSubmitContent: true,
    });

    const section = reviewExam.sections[0];
    expect(section.transcript).toBe("Full secret listening transcript");

    const group = section.questionGroups[0];
    expect(group.config.sampleAnswer).toBe("Secret sample answer text");
    expect(group.config.internalScoringNote).toBeUndefined();

    const question = group.questions[0] as unknown as Record<string, unknown>;
    expect(question.acceptedAnswers).toBeUndefined();
    expect(question.explanation).toBeUndefined();
  });
});
