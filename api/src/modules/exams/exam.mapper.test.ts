import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../common/errors/AppError.js";
import { assertOwnership } from "../../common/utils/ownership.util.js";
import * as minioConfig from "../../config/minio.js";
import { presignMediaMap } from "../attempts/attempt-candidate.builder.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { MediaModel } from "../media/media.model.js";
import { canStudentAccessExam } from "./exam.access.js";
import {
  buildCollectionFilter,
  compareExamTitles,
  mapSections,
  normalizeBannerUrl,
  serializePostSubmissionResources,
  serializeLessonContent,
  serializeQuestionGroup,
  toStoredBannerUrl,
} from "./exam.mapper.js";
import type { IExam, IQuestionGroup } from "./exam.model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("retains both the external solution link and the uploaded resource", () => {
  const id = new mongoose.Types.ObjectId();
  const result = serializePostSubmissionResources({
    solutionDocumentMediaId: id, solutionDocumentUrl: "https://external.example/notes"
  }, new Map([[id.toString(), "/file"]]));
  expect(result?.solutionDocumentUrl).toBe("https://external.example/notes");
});

it("serializes auxiliary exercise groups with their image preview", () => {
  const group = { _id: new mongoose.Types.ObjectId(), groupType: "form_completion",
    config: { imageMediaId: new mongoose.Types.ObjectId().toString() }, questions: [] } as unknown as IQuestionGroup;
  const imageId = String(group.config?.imageMediaId);
  const data = serializeLessonContent({ preVocabulary: { cards: [], warmupGroups: [group] } }, new Map([[imageId, "/image"]]));
  expect(data?.preVocabulary?.warmupGroups?.[0]).toMatchObject({ id: group._id.toString(), media: [{ url: "/image" }] });
});

describe("mapSections", () => {
  it("converts hex strings to ObjectIds for mediaIds and group ids", () => {
    const groupId = new mongoose.Types.ObjectId().toString();
    const m1 = new mongoose.Types.ObjectId().toString();

    const sections = mapSections([
      {
        skill: "listening",
        part: 1,
        title: "Section 1",
        instructions: "Listen carefully",
        passageText: undefined,
        mediaIds: [m1],
        questionGroups: [
          {
            _id: groupId,
            groupType: "form_completion",
            instructions: "Complete the notes.",
            config: { maxWords: 1 },
            questions: [
              {
                questionNumber: 1,
                prompt: "City: [1]",
                acceptedAnswers: ["london"],
                points: 1,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ]);

    expect(sections).toHaveLength(1);
    expect(sections[0].skill).toBe("listening");
    expect(sections[0].part).toBe(1);
    expect(sections[0].mediaIds?.[0].toString()).toBe(m1);
    expect(sections[0].questionGroups).toHaveLength(1);
    expect(sections[0].questionGroups[0].groupType).toBe("form_completion");
    expect(sections[0].questionGroups[0]._id?.toString()).toBe(groupId);
  });
});

describe("assertOwnership", () => {
  const creatorId = new mongoose.Types.ObjectId();

  it("permits admin role to manage any exam", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, "admin-user", "admin")).not.toThrow();
  });

  it("permits the creator teacher to manage their exam", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, creatorId.toString(), "teacher")).not.toThrow();
  });

  it("throws ForbiddenError for a non-owner teacher", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, "stranger-teacher", "teacher")).toThrow(ForbiddenError);
  });
});

describe("compareExamTitles & buildCollectionFilter", () => {
  it("compares titles naturally so CAM 8 < CAM 9 < CAM 10", () => {
    expect(compareExamTitles("CAM 8", "CAM 9")).toBeLessThan(0);
    expect(compareExamTitles("CAM 9", "CAM 10")).toBeLessThan(0);
    expect(compareExamTitles("CAM 10", "CAM 8")).toBeGreaterThan(0);
  });

  it("builds alias filters for Cambridge, Vol, Road to IELTS and custom groups", () => {
    const read = (filter: Record<string, unknown>) => {
      const or = filter.$or as Array<Record<string, RegExp>>;
      return or[0]["curriculum.collectionName"];
    };

    expect(read(buildCollectionFilter("Cambridge")).test("Cam 8")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Cam")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Cambridge IELTS 18")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Actual Test 1")).toBe(false);
    expect(read(buildCollectionFilter("Vol")).test("Vol 2")).toBe(true);
    expect(read(buildCollectionFilter("Vol")).test("Volume 1")).toBe(true);
    expect(read(buildCollectionFilter("Road to IELTS")).test("Road to IELTS 2024")).toBe(true);
    expect(read(buildCollectionFilter("Actual Test")).test("Actual Test 1")).toBe(true);
  });
});

describe("closed exam student access (canStudentAccessExam)", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId();

  it("allows a closed exam when the student already has an attempt", async () => {
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    await expect(
      canStudentAccessExam(studentId, {
        _id: examId,
        status: "closed",
        kind: "mock",
        createdBy: new mongoose.Types.ObjectId(),
      } as never)
    ).resolves.toBe(true);
  });

  it("denies a closed exam when the student never attempted it", async () => {
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      canStudentAccessExam(studentId, {
        _id: examId,
        status: "closed",
        kind: "practice",
        createdBy: new mongoose.Types.ObjectId(),
      } as never)
    ).resolves.toBe(false);
  });
});

describe("serializeQuestionGroup & banner re-exports", () => {
  it("resolves group image originalName from presignMediaMap and falls back to empty string for raw Map", async () => {
    const imageId = new mongoose.Types.ObjectId();
    const mediaDoc = {
      _id: imageId,
      key: "images/diagram.png",
      type: "image" as const,
      originalName: "diagram.png",
    };

    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([mediaDoc]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/diagram.png"
    );

    const group: IQuestionGroup = {
      _id: new mongoose.Types.ObjectId(),
      groupType: "diagram_labelling",
      instructions: "Label",
      config: { imageMediaId: imageId.toString() },
      questions: [],
    };

    const examStub = {
      _id: new mongoose.Types.ObjectId(),
      title: "Diagram Exam",
      sections: [
        {
          skill: "listening",
          part: 1,
          mediaIds: [],
          questionGroups: [group],
        },
      ],
    } as unknown as IExam;

    const presignedMap = await presignMediaMap(examStub, 3600);
    const serialized = serializeQuestionGroup(group, presignedMap);
    expect(serialized.media).toEqual([
      {
        id: imageId.toString(),
        url: "https://cdn.example.com/presigned/diagram.png",
        type: "image",
        originalName: "diagram.png",
      },
    ]);

    const rawMap = new Map([[imageId.toString(), "https://media.local/diagram.png"]]);
    expect(serializeQuestionGroup(group, rawMap).media).toEqual([
      {
        id: imageId.toString(),
        url: "https://media.local/diagram.png",
        type: "image",
        originalName: "",
      },
    ]);
  });

  it("re-exports normalizeBannerUrl and toStoredBannerUrl from config/minio", () => {
    expect(normalizeBannerUrl).toBe(minioConfig.normalizeBannerUrl);
    expect(toStoredBannerUrl).toBe(minioConfig.toStoredBannerUrl);
  });
});
