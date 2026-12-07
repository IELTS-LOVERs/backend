import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../common/utils/logger.js";
import { CollectionModel } from "../collections/collection.model.js";
import { MediaModel } from "../media/media.model.js";
import { deleteMedia } from "../media/media.service.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel } from "../users/user.model.js";
import { UserVocabularyModel } from "../vocabulary/user-vocabulary.model.js";
import { ExamModel, type IExam } from "./exam.model.js";
import { validateExamReadyForPublish } from "./exam.publish-validator.js";
import {
  CreateExamSchema,
  QuestionGroupConfigObjectSchema,
  WRITING_TASK1_TYPES,
  WRITING_TASK2_TYPES,
  WritingTaskTypeEnum,
} from "./exam.validation.js";

const oid = () => new mongoose.Types.ObjectId().toString();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Writing 5+3 subtypes & QuestionGroup validation", () => {
  it("exports WRITING_TASK1_TYPES (5) and WRITING_TASK2_TYPES (3) and includes 'rare' in WritingTaskTypeEnum", () => {
    expect([...WRITING_TASK1_TYPES]).toEqual([
      "dynamic",
      "static",
      "maps",
      "process",
      "rare",
    ]);
    expect([...WRITING_TASK2_TYPES]).toEqual([
      "opinion",
      "discussion",
      "two_part_questions",
    ]);
    expect(WritingTaskTypeEnum.options).toContain("rare");
  });

  it("accepts all 5 Task 1 subtypes on writing_task_1 and rejects Task 2 subtypes on writing_task_1", () => {
    for (const subtype of WRITING_TASK1_TYPES) {
      const res = CreateExamSchema.safeParse({
        body: {
          title: `Writing Task 1 - ${subtype}`,
          kind: "practice",
          sections: [
            {
              skill: "writing",
              part: 1,
              questionGroups: [
                {
                  groupType: "writing_task_1",
                  config: { writingTaskType: subtype, minWords: 150 },
                  questions: [{ questionNumber: 1, prompt: "Describe the chart." }],
                },
              ],
            },
          ],
        },
      });
      expect(res.success).toBe(true);
    }

    for (const invalidForTask1 of WRITING_TASK2_TYPES) {
      const res = CreateExamSchema.safeParse({
        body: {
          title: `Writing Task 1 Invalid - ${invalidForTask1}`,
          kind: "practice",
          sections: [
            {
              skill: "writing",
              part: 1,
              questionGroups: [
                {
                  groupType: "writing_task_1",
                  config: { writingTaskType: invalidForTask1, minWords: 150 },
                  questions: [{ questionNumber: 1, prompt: "Describe the chart." }],
                },
              ],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    }
  });

  it("accepts all 3 Task 2 subtypes on writing_task_2 and rejects Task 1 subtypes (including 'rare') on writing_task_2", () => {
    for (const subtype of WRITING_TASK2_TYPES) {
      const res = CreateExamSchema.safeParse({
        body: {
          title: `Writing Task 2 - ${subtype}`,
          kind: "practice",
          sections: [
            {
              skill: "writing",
              part: 2,
              questionGroups: [
                {
                  groupType: "writing_task_2",
                  config: { writingTaskType: subtype, minWords: 250 },
                  questions: [{ questionNumber: 1, prompt: "Discuss both views." }],
                },
              ],
            },
          ],
        },
      });
      expect(res.success).toBe(true);
    }

    for (const invalidForTask2 of WRITING_TASK1_TYPES) {
      const res = CreateExamSchema.safeParse({
        body: {
          title: `Writing Task 2 Invalid - ${invalidForTask2}`,
          kind: "practice",
          sections: [
            {
              skill: "writing",
              part: 2,
              questionGroups: [
                {
                  groupType: "writing_task_2",
                  config: { writingTaskType: invalidForTask2, minWords: 250 },
                  questions: [{ questionNumber: 1, prompt: "Discuss." }],
                },
              ],
            },
          ],
        },
      });
      expect(res.success).toBe(false);
    }
  });

  it("allows omitted or null writingTaskType for backwards compatibility with legacy writing exams", () => {
    const res = CreateExamSchema.safeParse({
      body: {
        title: "Legacy Writing",
        sections: [
          {
            skill: "writing",
            part: 1,
            questionGroups: [
              {
                groupType: "writing_task_1",
                config: { writingTaskType: null, minWords: 150 },
                questions: [{ questionNumber: 1, prompt: "Legacy prompt" }],
              },
            ],
          },
        ],
      },
    });
    expect(res.success).toBe(true);
  });

  it("validates sampleAnswerDoc, sampleAnswerImageMediaId, and sampleVisibility on QuestionGroupConfigObjectSchema", () => {
    const imgId = oid();
    const valid = QuestionGroupConfigObjectSchema.safeParse({
      writingTaskType: "rare",
      sampleAnswerDoc: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Sample essay" }] }],
      },
      sampleAnswerImageMediaId: imgId,
      sampleVisibility: "during_practice",
    });
    expect(valid.success).toBe(true);

    const invalidVis = QuestionGroupConfigObjectSchema.safeParse({
      sampleVisibility: "public",
    });
    expect(invalidVis.success).toBe(false);

    const invalidMedia = QuestionGroupConfigObjectSchema.safeParse({
      sampleAnswerImageMediaId: "not-an-object-id",
    });
    expect(invalidMedia.success).toBe(false);
  });
});

describe("publish-validator warning for practice Writing missing writingTaskType", () => {
  it("logs a warning without throwing when a practice Writing exam lacks writingTaskType", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const exam = {
      _id: new mongoose.Types.ObjectId(),
      kind: "practice",
      scoringMode: "raw",
      durationMinutes: 30,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "writing",
          part: 1,
          title: "Task 1",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "writing_task_1",
              instructions: "",
              config: { minWords: 150 },
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Write about chart.",
                  acceptedAnswers: [],
                  points: 1,
                },
              ],
            },
          ],
        },
      ],
    } as unknown as IExam;

    expect(() => validateExamReadyForPublish(exam)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(
      "exam.publish_writing_task_type_missing",
      expect.objectContaining({
        examId: exam._id.toString(),
        groupType: "writing_task_1",
      })
    );
  });
});

describe("deleteMedia protection for sampleAnswerImageMediaId", () => {
  it("checks sections.questionGroups.config.sampleAnswerImageMediaId in ExamModel.exists and blocks deletion", async () => {
    const mediaId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();

    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: userId,
      key: "uploads/image/sample-chart.png",
    } as never);

    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null as never);
    const examExistsSpy = vi
      .spyOn(ExamModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      deleteMedia(mediaId.toString(), userId.toString(), "teacher")
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "MEDIA_IN_USE",
    });

    const query = examExistsSpy.mock.calls[0]?.[0] as { $or?: Array<Record<string, unknown>> };
    expect(query?.$or).toEqual(
      expect.arrayContaining([
        { "sections.questionGroups.config.sampleAnswerImageMediaId": mediaId.toString() },
      ])
    );
  });
});
