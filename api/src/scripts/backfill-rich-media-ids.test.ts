import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExamModel } from "../modules/exams/exam.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { runBackfillRichMediaIds } from "./backfill-rich-media-ids.js";

const cursorResult = <T>(docs: T[]) => ({
  lean: vi.fn().mockReturnValue({
    cursor: () =>
      (async function* () {
        for (const doc of docs) yield doc;
      })(),
  }),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("backfill-rich-media-ids migration script", () => {
  it("computes and writes richMediaIds for Exams and Questions when missing or stale", async () => {
    const examId = new mongoose.Types.ObjectId();
    const questionId = new mongoose.Types.ObjectId();
    const passageImg = new mongoose.Types.ObjectId();
    const expImg = new mongoose.Types.ObjectId();
    const solDocId = new mongoose.Types.ObjectId();
    const bankImg = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: examId,
      postSubmissionResources: {
        solutionDocumentMediaId: solDocId,
      },
      sections: [
        {
          skill: "reading",
          part: 1,
          passageDoc: {
            type: "doc",
            content: [{ type: "image", attrs: { mediaId: passageImg.toString() } }],
          },
          questionGroups: [
            {
              questions: [
                {
                  explanationDoc: {
                    type: "doc",
                    content: [{ type: "image", attrs: { mediaId: expImg.toString() } }],
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const questionDoc = {
      _id: questionId,
      instructionsDoc: {
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: bankImg.toString() } }],
      },
      config: {},
      questions: [],
    };

    vi.spyOn(ExamModel, "find").mockReturnValueOnce(cursorResult([examDoc]) as never);
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(cursorResult([questionDoc]) as never);

    let examUpdateArg: unknown;
    vi.spyOn(ExamModel, "updateOne").mockImplementationOnce((_filter: unknown, update: unknown) => {
      examUpdateArg = update;
      return Promise.resolve({ modifiedCount: 1 } as never);
    });

    let questionUpdateArg: unknown;
    vi.spyOn(QuestionModel, "updateOne").mockImplementationOnce(
      (_filter: unknown, update: unknown) => {
        questionUpdateArg = update;
        return Promise.resolve({ modifiedCount: 1 } as never);
      }
    );

    const res = await runBackfillRichMediaIds(false);

    expect(res).toEqual({
      examsChecked: 1,
      examsUpdated: 1,
      examsSkipped: 0,
      questionsChecked: 1,
      questionsUpdated: 1,
      questionsSkipped: 0,
    });

    const updatedExamIds = (
      (examUpdateArg as { $set: { richMediaIds: mongoose.Types.ObjectId[] } }).$set.richMediaIds
    )
      .map(String)
      .sort();
    expect(updatedExamIds).toEqual([passageImg, expImg, solDocId].map(String).sort());

    const updatedQuestionIds = (
      (questionUpdateArg as { $set: { richMediaIds: mongoose.Types.ObjectId[] } }).$set
        .richMediaIds
    ).map(String);
    expect(updatedQuestionIds).toEqual([bankImg.toString()]);
  });

  it("does not write in dry-run mode", async () => {
    const examDoc = {
      _id: new mongoose.Types.ObjectId(),
      sections: [],
    };
    const questionDoc = {
      _id: new mongoose.Types.ObjectId(),
      questions: [],
    };

    vi.spyOn(ExamModel, "find").mockReturnValueOnce(cursorResult([examDoc]) as never);
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(cursorResult([questionDoc]) as never);
    const examUpdateSpy = vi.spyOn(ExamModel, "updateOne");
    const questionUpdateSpy = vi.spyOn(QuestionModel, "updateOne");

    const res = await runBackfillRichMediaIds(true);

    expect(res.examsUpdated).toBe(1);
    expect(res.questionsUpdated).toBe(1);
    expect(examUpdateSpy).not.toHaveBeenCalled();
    expect(questionUpdateSpy).not.toHaveBeenCalled();
  });

  it("is idempotent: skips documents whose richMediaIds already match", async () => {
    const imgId = new mongoose.Types.ObjectId();
    const bankImgId = new mongoose.Types.ObjectId();

    const examDoc = {
      _id: new mongoose.Types.ObjectId(),
      richMediaIds: [imgId],
      sections: [
        {
          skill: "reading",
          part: 1,
          passageDoc: {
            type: "doc",
            content: [{ type: "image", attrs: { mediaId: imgId.toString() } }],
          },
          questionGroups: [],
        },
      ],
    };

    const questionDoc = {
      _id: new mongoose.Types.ObjectId(),
      richMediaIds: [bankImgId],
      instructionsDoc: {
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: bankImgId.toString() } }],
      },
      questions: [],
    };

    vi.spyOn(ExamModel, "find").mockReturnValueOnce(cursorResult([examDoc]) as never);
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(cursorResult([questionDoc]) as never);
    const examUpdateSpy = vi.spyOn(ExamModel, "updateOne");
    const questionUpdateSpy = vi.spyOn(QuestionModel, "updateOne");

    const res = await runBackfillRichMediaIds(false);

    expect(res).toEqual({
      examsChecked: 1,
      examsUpdated: 0,
      examsSkipped: 1,
      questionsChecked: 1,
      questionsUpdated: 0,
      questionsSkipped: 1,
    });
    expect(examUpdateSpy).not.toHaveBeenCalled();
    expect(questionUpdateSpy).not.toHaveBeenCalled();
  });
});
