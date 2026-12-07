import { describe, expect, it } from "vitest";
import { RichDocSchema } from "../rich-text/rich-doc.validation.js";
import { buildExplanationRichDoc, htmlToRichDoc } from "./exam-import.richdoc.js";
import { PatchExamImportDraftSchema } from "./exam-import.validation.js";

describe("exam-import backend challenger regressions", () => {
  it("strips multi-word Answer and Vietnamese Đáp án redundant prefixes without duplicating Giải thích", () => {
    const multiWord = buildExplanationRichDoc(
      "Question 1. Answer: NOT GIVEN. Explanation: The passage does not mention this."
    );
    expect(RichDocSchema.safeParse(multiWord.explanationDoc).success).toBe(true);
    expect(multiWord.explanation).toBe("The passage does not mention this.");
    expect(multiWord.explanation).not.toContain("Question 1");
    expect(multiWord.explanation).not.toContain("Answer:");

    const viAnswer = buildExplanationRichDoc(
      "Câu 1. Đáp án: TRUE - Giải thích: Đoạn 1 nêu rõ."
    );
    expect(RichDocSchema.safeParse(viAnswer.explanationDoc).success).toBe(true);
    expect(viAnswer.explanation).toBe("Đoạn 1 nêu rõ.");
    expect(viAnswer.explanation).not.toContain("Câu 1");
    expect(viAnswer.explanation).not.toContain("Đáp án:");
  });

  it("caps htmlToRichDoc fallback blocks <= 2,000 so RichDocSchema always validates on huge tables", () => {
    const bigLinesTable =
      "<table>" +
      Array.from(
        { length: 30 },
        () =>
          "<tr>" +
          Array.from(
            { length: 12 },
            () => "<td>a<br>b<br>c<br>d<br>e<br>f<br>g</td>"
          ).join("") +
          "</tr>"
      ).join("") +
      "</table>";
    const res = htmlToRichDoc(bigLinesTable.repeat(5));
    expect(Array.isArray(res.doc.content) ? res.doc.content.length : 0).toBeLessThanOrEqual(2000);
    expect(RichDocSchema.safeParse(res.doc).success).toBe(true);
  });

  it("confirms PatchExamImportDraftSchema rejects FE ImportGroupCard leaking writingTaskType=dynamic onto writing_task_2 and speaking_part_2 on part 1", () => {
    const validId = "507f1f77bcf86cd799439011";

    const writingLeak = PatchExamImportDraftSchema.safeParse({
      params: { id: validId },
      body: {
        draft: {
          title: "Writing Test",
          kind: "practice",
          durationMinutes: 60,
          sections: [
            {
              skill: "writing",
              part: 1,
              title: "Task 1",
              questionGroups: [
                {
                  groupType: "writing_task_2",
                  instructions: "",
                  config: { minWords: 150, writingTaskType: "dynamic" },
                  questions: [{ questionNumber: 1, prompt: "Essay", acceptedAnswers: [], points: 1 }],
                },
              ],
            },
          ],
        },
      },
    });
    expect(writingLeak.success).toBe(false);

    const speakingMismatch = PatchExamImportDraftSchema.safeParse({
      params: { id: validId },
      body: {
        draft: {
          title: "Speaking Test",
          kind: "practice",
          durationMinutes: 15,
          sections: [
            {
              skill: "speaking",
              part: 1,
              title: "Part 1",
              questionGroups: [
                {
                  groupType: "speaking_part_2",
                  instructions: "",
                  config: {},
                  questions: [{ questionNumber: 1, prompt: "Describe", acceptedAnswers: [], points: 1 }],
                },
              ],
            },
          ],
        },
      },
    });
    expect(speakingMismatch.success).toBe(false);
  });
});
