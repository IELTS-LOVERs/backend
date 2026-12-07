import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  CreateExamSchema,
  LessonContentSchema,
  UpdateExamLessonSchema,
  UpdateExamSchema,
} from "./exam.validation.js";

const oid = () => new mongoose.Types.ObjectId().toString();

describe("ExamSection audioIntroEndSeconds validation", () => {
  it("accepts 0..600, null, and omitted audioIntroEndSeconds", () => {
    const examId = oid();
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Listening Test",
          kind: "practice",
          sections: [{ skill: "listening", part: 1, audioIntroEndSeconds: 12.5 }],
        },
      }).success
    ).toBe(true);

    expect(
      UpdateExamSchema.safeParse({
        params: { id: examId },
        body: {
          sections: [{ skill: "listening", part: 1, audioIntroEndSeconds: null }],
        },
      }).success
    ).toBe(true);

    expect(
      UpdateExamSchema.safeParse({
        params: { id: examId },
        body: {
          sections: [{ skill: "listening", part: 1 }],
        },
      }).success
    ).toBe(true);
  });

  it("rejects audioIntroEndSeconds < 0 or > 600", () => {
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Listening Test",
          sections: [{ skill: "listening", part: 1, audioIntroEndSeconds: -1 }],
        },
      }).success
    ).toBe(false);

    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Listening Test",
          sections: [{ skill: "listening", part: 1, audioIntroEndSeconds: 601 }],
        },
      }).success
    ).toBe(false);
  });
});

describe("LessonContentSchema & UpdateExamLessonSchema", () => {
  it("accepts a full valid Listening + Reading lessonContent payload", () => {
    const examId = oid();
    const sectionId = oid();
    const cardId = oid();
    const mediaId = oid();

    const parsed = UpdateExamLessonSchema.safeParse({
      params: { id: examId },
      body: {
        practiceFlow: {
          swapStep3And4: true,
          listeningIntroEndSeconds: 15,
        },
        audioIntroBySection: [{ sectionId, seconds: 14.5 }],
        lessonContent: {
          preVocabulary: {
            introText: "Warm up before listening",
            introImageMediaId: mediaId,
            cards: [
              {
                _id: cardId,
                word: "sustainable",
                phonetic: "/səˈsteɪ.nə.bəl/",
                partOfSpeech: "adjective",
                meaning: "bền vững",
                meaningEn: "able to continue over time",
                examples: ["Sustainable energy is essential."],
                synonyms: ["renewable"],
                antonyms: ["unsustainable"],
                audioMediaId: mediaId,
                imageMediaId: mediaId,
              },
            ],
            warmupGroups: [
              {
                groupType: "multiple_choice_single",
                instructions: "Pick one",
                config: { options: [{ id: "A", text: "One" }] },
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "What does sustainable mean?",
                    acceptedAnswers: ["A"],
                    points: 1,
                  },
                ],
              },
            ],
          },
          dictation: {
            segments: [
              {
                sectionId,
                order: 1,
                speaker: "Tutor",
                startSec: 15,
                endSec: 22.5,
                clozeText: "We need {{b1}} and {{b2}}.",
                blanks: [
                  { key: "b1", acceptedAnswers: ["solar", "solar power"] },
                  { key: "b2", acceptedAnswers: ["wind"] },
                ],
              },
            ],
          },
          postVocabulary: {
            imageMatching: {
              showWordBank: true,
              items: [
                {
                  cardId,
                  imageMediaId: mediaId,
                  acceptedAnswers: ["sustainable"],
                },
              ],
            },
            miniReading: {
              passageText: "Short follow-up text.",
              questionGroups: [
                {
                  groupType: "true_false_not_given",
                  instructions: "Decide",
                  questions: [
                    {
                      questionNumber: 1,
                      prompt: "Energy is important.",
                      acceptedAnswers: ["TRUE"],
                    },
                  ],
                },
              ],
            },
            exerciseGroups: [
              {
                groupType: "sentence_completion",
                instructions: "Complete",
                questions: [
                  {
                    questionNumber: 1,
                    prompt: "It is ____.",
                    acceptedAnswers: ["sustainable"],
                  },
                ],
              },
            ],
            summaryWriting: {
              promptText: "Summarize in 100-120 words.",
              outlineHints: ["Sentence 1: Topic", "Sentence 2: Detail"],
              targetCardIds: [cardId],
            },
          },
        },
      },
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.body.lessonContent?.postVocabulary?.summaryWriting?.minWords).toBe(100);
      expect(parsed.data.body.lessonContent?.postVocabulary?.summaryWriting?.maxWords).toBe(120);
    }
  });

  it("allows empty body or null lessonContent / practiceFlow without injecting defaults", () => {
    const examId = oid();
    const empty = UpdateExamLessonSchema.safeParse({
      params: { id: examId },
      body: {},
    });
    expect(empty.success).toBe(true);
    if (empty.success) {
      expect(empty.data.body.lessonContent).toBeUndefined();
      expect(empty.data.body.practiceFlow).toBeUndefined();
    }

    const nulled = UpdateExamLessonSchema.safeParse({
      params: { id: examId },
      body: { lessonContent: null, practiceFlow: null },
    });
    expect(nulled.success).toBe(true);
  });

  describe("dictation segment rules", () => {
    const sectionId = oid();

    it("rejects {{key}} in clozeText without matching entry in blanks", () => {
      const res = LessonContentSchema.safeParse({
        dictation: {
          segments: [
            {
              sectionId,
              order: 1,
              startSec: 0,
              endSec: 10,
              clozeText: "Hello {{b1}} and {{b2}}",
              blanks: [{ key: "b1", acceptedAnswers: ["world"] }],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    });

    it("rejects extra entry in blanks not present in clozeText", () => {
      const res = LessonContentSchema.safeParse({
        dictation: {
          segments: [
            {
              sectionId,
              order: 1,
              startSec: 0,
              endSec: 10,
              clozeText: "Hello {{b1}}",
              blanks: [
                { key: "b1", acceptedAnswers: ["world"] },
                { key: "b2", acceptedAnswers: ["extra"] },
              ],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    });

    it("rejects duplicate {{b1}} placeholder in clozeText", () => {
      const res = LessonContentSchema.safeParse({
        dictation: {
          segments: [
            {
              sectionId,
              order: 1,
              startSec: 0,
              endSec: 10,
              clozeText: "Hello {{b1}} and {{b1}}",
              blanks: [{ key: "b1", acceptedAnswers: ["world"] }],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    });

    it("rejects non-bN placeholder keys", () => {
      const res = LessonContentSchema.safeParse({
        dictation: {
          segments: [
            {
              sectionId,
              order: 1,
              startSec: 0,
              endSec: 10,
              clozeText: "Hello {{blank1}}",
              blanks: [{ key: "blank1", acceptedAnswers: ["world"] }],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    });

    it("rejects startSec >= endSec and endSec > 7200", () => {
      expect(
        LessonContentSchema.safeParse({
          dictation: {
            segments: [
              {
                sectionId,
                order: 1,
                startSec: 10,
                endSec: 10,
                clozeText: "Hello {{b1}}",
                blanks: [{ key: "b1", acceptedAnswers: ["world"] }],
              },
            ],
          },
        }).success
      ).toBe(false);

      expect(
        LessonContentSchema.safeParse({
          dictation: {
            segments: [
              {
                sectionId,
                order: 1,
                startSec: 0,
                endSec: 7201,
                clozeText: "Hello {{b1}}",
                blanks: [{ key: "b1", acceptedAnswers: ["world"] }],
              },
            ],
          },
        }).success
      ).toBe(false);
    });

    it("rejects > 200 dictation segments", () => {
      const segments = Array.from({ length: 201 }, (_, idx) => ({
        sectionId,
        order: idx + 1,
        startSec: idx,
        endSec: idx + 1,
        clozeText: "Word {{b1}}",
        blanks: [{ key: "b1", acceptedAnswers: ["ok"] }],
      }));
      expect(
        LessonContentSchema.safeParse({ dictation: { segments } }).success
      ).toBe(false);
    });
  });

  describe("objective question groups rules", () => {
    it("rejects writing_task_1 and writing_task_2 in warmupGroups, miniReading, and exerciseGroups", () => {
      const badGroup = {
        groupType: "writing_task_1",
        instructions: "Write",
        questions: [{ questionNumber: 1, prompt: "Essay", acceptedAnswers: ["n/a"] }],
      };
      expect(
        LessonContentSchema.safeParse({ preVocabulary: { warmupGroups: [badGroup] } }).success
      ).toBe(false);
      expect(
        LessonContentSchema.safeParse({
          postVocabulary: { miniReading: { questionGroups: [badGroup] } },
        }).success
      ).toBe(false);
      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            exerciseGroups: [{ ...badGroup, groupType: "writing_task_2" }],
          },
        }).success
      ).toBe(false);
    });

    it("rejects objective question with no acceptedAnswers", () => {
      const groupWithEmptyAnswers = {
        groupType: "multiple_choice_single",
        instructions: "Pick",
        questions: [{ questionNumber: 1, prompt: "Q1", acceptedAnswers: [] }],
      };
      expect(
        LessonContentSchema.safeParse({
          preVocabulary: { warmupGroups: [groupWithEmptyAnswers] },
        }).success
      ).toBe(false);
      expect(
        LessonContentSchema.safeParse({
          postVocabulary: { exerciseGroups: [groupWithEmptyAnswers] },
        }).success
      ).toBe(false);
    });

    it("enforces max question counts across groups (warmup <= 20, miniReading <= 15, exercise <= 30)", () => {
      const makeQuestions = (count: number) =>
        Array.from({ length: count }, (_, idx) => ({
          questionNumber: idx + 1,
          prompt: `Q${idx + 1}`,
          acceptedAnswers: ["A"],
        }));

      expect(
        LessonContentSchema.safeParse({
          preVocabulary: {
            warmupGroups: [
              { groupType: "short_answer", questions: makeQuestions(11) },
              { groupType: "short_answer", questions: makeQuestions(10) },
            ],
          },
        }).success
      ).toBe(false);

      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            miniReading: {
              questionGroups: [{ groupType: "short_answer", questions: makeQuestions(16) }],
            },
          },
        }).success
      ).toBe(false);

      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            exerciseGroups: [
              { groupType: "short_answer", questions: makeQuestions(16) },
              { groupType: "short_answer", questions: makeQuestions(15) },
            ],
          },
        }).success
      ).toBe(false);
    });
  });

  describe("summaryWriting & card limits", () => {
    it("rejects summaryWriting when maxWords < minWords or targetCardIds > 15", () => {
      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            summaryWriting: {
              promptText: "Summarize",
              minWords: 120,
              maxWords: 100,
            },
          },
        }).success
      ).toBe(false);

      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            summaryWriting: {
              promptText: "Summarize",
              minWords: 100,
              maxWords: 120,
              targetCardIds: Array.from({ length: 16 }, () => oid()),
            },
          },
        }).success
      ).toBe(false);
    });

    it("rejects > 40 preVocabulary cards or > 20 imageMatching items", () => {
      expect(
        LessonContentSchema.safeParse({
          preVocabulary: {
            cards: Array.from({ length: 41 }, (_, i) => ({
              word: `word${i}`,
              meaning: `nghĩa ${i}`,
            })),
          },
        }).success
      ).toBe(false);

      const mediaId = oid();
      expect(
        LessonContentSchema.safeParse({
          postVocabulary: {
            imageMatching: {
              showWordBank: true,
              items: Array.from({ length: 21 }, (_, i) => ({
                imageMediaId: mediaId,
                acceptedAnswers: [`ans${i}`],
              })),
            },
          },
        }).success
      ).toBe(false);
    });
  });
});
