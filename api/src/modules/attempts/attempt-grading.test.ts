import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  buildResultDetails,
  checkWordLimit,
  collectExamQuestionBuckets,
  gradeGroupedQuestions,
  gradeGroupedQuestionsDetailed,
  serializeScores,
  shouldEnforceWordLimit,
  WORD_LIMIT_GROUP_TYPES,
} from "./attempt-grading.js";
import type { RawExamObject } from "./attempt.types.js";

function makeGroupQuestion(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    questionNumber: 1,
    prompt: "Write the answer.",
    acceptedAnswers: ["secret-answer"],
    points: 1,
    explanation: "secret-explanation",
    mediaIds: [] as unknown[],
    ...overrides,
  };
}

function makeGroup(overrides: Record<string, unknown> = {}) {
  const { questions, ...rest } = overrides;
  return {
    _id: new mongoose.Types.ObjectId(),
    groupType: "form_completion",
    instructions: "",
    config: {},
    questions: (questions as unknown[] | undefined) ?? [makeGroupQuestion()],
    ...rest,
  };
}

describe("collectExamQuestionBuckets", () => {
  it("is skill-aware: only flags and grades skills present in the exam", () => {
    const examObj: RawExamObject = {
      _id: new mongoose.Types.ObjectId(),
      title: "Writing only",
      sections: [
        {
          skill: "writing",
          part: 1,
          title: "Task 1",
          questionGroups: [makeGroup({ groupType: "writing_task_1" })] as never,
        },
      ],
    };

    const buckets = collectExamQuestionBuckets(examObj);

    expect(buckets.hasWriting).toBe(true);
    expect(buckets.hasListening).toBe(false);
    expect(buckets.hasReading).toBe(false);
    expect(buckets.listeningGrouped).toHaveLength(0);
    expect(buckets.readingGrouped).toHaveLength(0);
  });

  it("separates listening and reading questions", () => {
    const examObj: RawExamObject = {
      _id: new mongoose.Types.ObjectId(),
      title: "L/R",
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "L1",
          questionGroups: [makeGroup()] as never,
        },
        {
          skill: "reading",
          part: 1,
          title: "R1",
          questionGroups: [makeGroup()] as never,
        },
      ],
    };

    const buckets = collectExamQuestionBuckets(examObj);

    expect(buckets.hasListening).toBe(true);
    expect(buckets.hasReading).toBe(true);
    expect(buckets.hasWriting).toBe(false);
    expect(buckets.listeningGrouped).toHaveLength(1);
    expect(buckets.readingGrouped).toHaveLength(1);
  });
});

describe("shouldEnforceWordLimit & checkWordLimit", () => {
  it("returns true only for completion/short-answer group types", () => {
    for (const type of WORD_LIMIT_GROUP_TYPES) {
      expect(shouldEnforceWordLimit(type)).toBe(true);
    }
    expect(shouldEnforceWordLimit("multiple_choice_single")).toBe(false);
    expect(shouldEnforceWordLimit("true_false_not_given")).toBe(false);
    expect(shouldEnforceWordLimit("writing_task_1")).toBe(false);
  });

  it("validates word counts against maxWords boundary", () => {
    expect(checkWordLimit("one two three four", {})).toBe(true);
    expect(checkWordLimit("  one   two  ", { maxWords: 2 })).toBe(true);
    expect(checkWordLimit("one two three", { maxWords: 2 })).toBe(false);
  });

  it("allows a number alongside maxWords when allowNumbers is enabled or omitted (IELTS AND/OR A NUMBER)", () => {
    expect(checkWordLimit("48 North Avenue", { maxWords: 2, allowNumbers: true })).toBe(true);
    expect(checkWordLimit("48 North Avenue", { maxWords: 2 })).toBe(true);
    expect(checkWordLimit("$15 per week", { maxWords: 2, allowNumbers: true })).toBe(true);
    expect(checkWordLimit("21st July 2026", { maxWords: 2, allowNumbers: true })).toBe(true);
    expect(checkWordLimit("10:30 in morning", { maxWords: 2, allowNumbers: true })).toBe(true);
    expect(checkWordLimit("48", { maxWords: 1, allowNumbers: true })).toBe(true);
    // Rejects when non-number words still exceed maxWords or too many extra numbers
    expect(checkWordLimit("48 North East Avenue", { maxWords: 2, allowNumbers: true })).toBe(false);
    expect(checkWordLimit("48 99 North Avenue", { maxWords: 2, allowNumbers: true })).toBe(false);
    // Respects explicit allowNumbers: false
    expect(checkWordLimit("48 North Avenue", { maxWords: 2, allowNumbers: false })).toBe(false);
  });
});

describe("gradeGroupedQuestions word limit (FIX-11)", () => {
  const qId = new mongoose.Types.ObjectId();
  const answers = [{ questionId: qId, value: "one two three" }];

  it("grades '48 North Avenue' as correct under maxWords=2 with allowNumbers", () => {
    const score = gradeGroupedQuestions(
      [{ questionId: qId, value: "48 North Avenue" }],
      [
        {
          _id: qId,
          questionNumber: 3,
          acceptedAnswers: ["48 North Avenue"],
          points: 1,
          groupConfig: { maxWords: 2, allowNumbers: true },
          groupType: "form_completion",
        },
      ]
    );

    expect(score).toBe(1);
  });

  it("ignores maxWords for non-completion group types", () => {
    const score = gradeGroupedQuestions(answers, [
      {
        _id: qId,
        questionNumber: 1,
        acceptedAnswers: ["one two three"],
        points: 1,
        groupConfig: { maxWords: 2 },
        groupType: "multiple_choice_single",
      },
    ]);

    expect(score).toBe(1);
  });

  it("enforces maxWords for completion group types", () => {
    const score = gradeGroupedQuestions(answers, [
      {
        _id: qId,
        questionNumber: 1,
        acceptedAnswers: ["one two three"],
        points: 1,
        groupConfig: { maxWords: 2 },
        groupType: "summary_completion",
      },
    ]);

    expect(score).toBe(0);
  });
});

describe("gradeGroupedQuestions counts", () => {
  it("returns correct, wrong and blank counts", () => {
    const q1 = new mongoose.Types.ObjectId();
    const q2 = new mongoose.Types.ObjectId();
    const q3 = new mongoose.Types.ObjectId();

    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q1, value: "right" },
        { questionId: q2, value: "wrong" },
      ],
      [
        {
          _id: q1,
          questionNumber: 1,
          acceptedAnswers: ["right"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
        {
          _id: q2,
          questionNumber: 2,
          acceptedAnswers: ["correct"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
        {
          _id: q3,
          questionNumber: 3,
          acceptedAnswers: ["answer"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
      ]
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 1,
    });
  });
});

describe("gradeGroupedQuestions multiple-answer groups", () => {
  const q9 = new mongoose.Types.ObjectId();
  const q10 = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId().toString();

  const questions = [
    {
      _id: q9,
      questionNumber: 9,
      acceptedAnswers: ["A"],
      points: 1,
      groupConfig: {},
      groupType: "multiple_choice_multiple" as const,
      groupId,
    },
    {
      _id: q10,
      questionNumber: 10,
      acceptedAnswers: ["E"],
      points: 1,
      groupConfig: {},
      groupType: "multiple_choice_multiple" as const,
      groupId,
    },
  ];

  it("awards one point per correct letter, whatever the box order", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "E" },
        { questionId: q10, value: "A" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 2,
      correctCount: 2,
      wrongCount: 0,
      blankCount: 0,
    });
  });

  it("keeps the point for a half-correct pair", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "A" },
        { questionId: q10, value: "C" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 0,
    });
  });

  it("does not award the same letter twice", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "A" },
        { questionId: q10, value: "A" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 0,
    });
  });

  it("grades legacy groups that stored both letters in one box", () => {
    const legacy = [
      {
        _id: q9,
        questionNumber: 9,
        acceptedAnswers: ["A", "E"],
        points: 1,
        groupConfig: {},
        groupType: "multiple_choice_multiple" as const,
        groupId,
      },
    ];

    expect(
      gradeGroupedQuestionsDetailed(
        [{ questionId: q9, value: "E, A" }],
        legacy
      )
    ).toEqual({ rawScore: 1, correctCount: 1, wrongCount: 0, blankCount: 0 });

    expect(
      gradeGroupedQuestionsDetailed(
        [{ questionId: q9, value: "A, C" }],
        legacy
      )
    ).toEqual({ rawScore: 0, correctCount: 0, wrongCount: 1, blankCount: 0 });
  });
});

describe("result snapshots (buildResultDetails)", () => {
  function makeExamWithQuestion(questionId: mongoose.Types.ObjectId) {
    return {
      _id: new mongoose.Types.ObjectId(),
      title: "Snap",
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              groupType: "short_answer",
              config: {},
              questions: [
                {
                  _id: questionId,
                  questionNumber: 1,
                  prompt: "City?",
                  acceptedAnswers: ["london"],
                  points: 2,
                  explanation: "capital of the UK",
                },
              ],
            },
          ],
        },
      ],
    };
  }

  it("freezes answers, keys, explanationDoc and recomputed totals", () => {
    const questionId = new mongoose.Types.ObjectId();
    const exam = makeExamWithQuestion(questionId);
    const expDoc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "UK capital" }] }],
    };
    (exam.sections[0].questionGroups[0].questions[0] as Record<string, unknown>).explanationDoc =
      expDoc;

    const snapshot = buildResultDetails(exam as never, [
      { questionId, value: "london" },
    ]);

    expect(snapshot.questionCount).toBe(1);
    expect(snapshot.totalPoints).toBe(2);
    expect(snapshot.details).toHaveLength(1);
    expect(snapshot.details[0]).toMatchObject({
      questionNumber: 1,
      groupType: "short_answer",
      skill: "listening",
      studentAnswer: "london",
      acceptedAnswers: ["london"],
      isCorrect: true,
      explanation: "capital of the UK",
      explanationDoc: expDoc,
      prompt: "City?",
    });
  });

  it("marks blank answers as incorrect", () => {
    const questionId = new mongoose.Types.ObjectId();
    const snapshot = buildResultDetails(
      makeExamWithQuestion(questionId) as never,
      []
    );

    expect(snapshot.details[0].studentAnswer).toBeNull();
    expect(snapshot.details[0].isCorrect).toBe(false);
  });

  it("keeps writing out of the correct/total counts in a practice snapshot", () => {
    const readingId = new mongoose.Types.ObjectId();
    const writingId = new mongoose.Types.ObjectId();
    const exam = {
      _id: new mongoose.Types.ObjectId(),
      title: "Mixed",
      sections: [
        {
          skill: "reading",
          part: 1,
          title: "P1",
          questionGroups: [
            {
              groupType: "short_answer",
              config: {},
              questions: [
                { _id: readingId, questionNumber: 1, prompt: "City?", acceptedAnswers: ["london"], points: 1 },
              ],
            },
          ],
        },
        {
          skill: "writing",
          part: 1,
          title: "W1",
          questionGroups: [
            {
              groupType: "writing_task_1",
              config: {},
              questions: [
                { _id: writingId, questionNumber: 1, prompt: "Report", acceptedAnswers: [], points: 1 },
              ],
            },
          ],
        },
      ],
    };

    const snapshot = buildResultDetails(exam as never, [
      { questionId: readingId, value: "london" },
      { questionId: writingId, value: "My essay about the chart." },
    ]);

    expect(snapshot.details).toHaveLength(2);
    expect(snapshot.questionCount).toBe(1);
    expect(snapshot.totalPoints).toBe(1);
    const writing = snapshot.details.find((d) => d.skill === "writing");
    expect(writing?.studentAnswer).toBe("My essay about the chart.");
    expect(writing?.mediaIds).toEqual([]);
    expect(writing?.points).toBe(1);
  });

  it("deduplicates writing mediaIds across group config, question media, and single-writing section media", () => {
    const sharedMedia = new mongoose.Types.ObjectId();
    const qOnlyMedia = new mongoose.Types.ObjectId();
    const sectionOnlyMedia = new mongoose.Types.ObjectId();
    const writingQ1 = new mongoose.Types.ObjectId();
    const writingQ2 = new mongoose.Types.ObjectId();

    const singleGroupExam = {
      _id: new mongoose.Types.ObjectId(),
      title: "Single Writing",
      sections: [
        {
          skill: "writing",
          part: 1,
          title: "Task 1",
          mediaIds: [sharedMedia, sectionOnlyMedia],
          questionGroups: [
            {
              groupType: "writing_task_1",
              config: { imageMediaId: sharedMedia.toString() },
              questions: [
                {
                  _id: writingQ1,
                  questionNumber: 1,
                  prompt: "Describe chart",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [sharedMedia, qOnlyMedia],
                },
              ],
            },
          ],
        },
      ],
    };

    const singleSnapshot = buildResultDetails(singleGroupExam as never, []);
    expect(singleSnapshot.details[0].mediaIds?.map((id) => id.toString())).toEqual([
      sharedMedia.toString(),
      qOnlyMedia.toString(),
      sectionOnlyMedia.toString(),
    ]);

    // When multiple writing groups exist in one section, section-level media must NOT bleed across tasks.
    const multiGroupExam = {
      _id: new mongoose.Types.ObjectId(),
      title: "Multi Writing",
      sections: [
        {
          skill: "writing",
          part: 1,
          title: "Writing",
          mediaIds: [sectionOnlyMedia],
          questionGroups: [
            {
              groupType: "writing_task_1",
              config: { imageMediaId: sharedMedia.toString() },
              questions: [
                { _id: writingQ1, questionNumber: 1, prompt: "T1", acceptedAnswers: [], points: 1, mediaIds: [] },
              ],
            },
            {
              groupType: "writing_task_2",
              config: {},
              questions: [
                { _id: writingQ2, questionNumber: 2, prompt: "T2", acceptedAnswers: [], points: 1, mediaIds: [] },
              ],
            },
          ],
        },
      ],
    };

    const multiSnapshot = buildResultDetails(multiGroupExam as never, []);
    expect(multiSnapshot.details[0].mediaIds?.map((id) => id.toString())).toEqual([
      sharedMedia.toString(),
    ]);
    expect(multiSnapshot.details[1].mediaIds).toEqual([]);
  });
});

describe("serializeScores", () => {
  it("returns all score keys safely when input is undefined or partial", () => {
    expect(serializeScores(undefined)).toEqual({
      listeningRaw: undefined,
      listeningBand: undefined,
      readingRaw: undefined,
      readingBand: undefined,
      writingTask1Band: undefined,
      writingTask2Band: undefined,
      writingBand: undefined,
      speakingBand: undefined,
      overallBand: undefined,
    });

    expect(serializeScores({ listeningRaw: 30, listeningBand: 7 })).toEqual({
      listeningRaw: 30,
      listeningBand: 7,
      readingRaw: undefined,
      readingBand: undefined,
      writingTask1Band: undefined,
      writingTask2Band: undefined,
      writingBand: undefined,
      speakingBand: undefined,
      overallBand: undefined,
    });
  });
});
