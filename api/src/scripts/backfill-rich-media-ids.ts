import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose, { type Types } from "mongoose";
import { connectDB, disconnectDB } from "../config/database.js";
import { collectExamReferencedMediaIds } from "../modules/exams/exam.mapper.js";
import { CourseModel } from "../modules/courses/course.model.js";
import { CourseLessonModel } from "../modules/courses/course-lesson.model.js";
import { collectRichDocMediaIds } from "../modules/rich-text/rich-doc.validation.js";
import { ExamModel, type IExam } from "../modules/exams/exam.model.js";
import { QuestionModel, type IQuestion } from "../modules/questions/question.model.js";
import { collectQuestionRichMediaIds } from "../modules/questions/question.service.js";

type LeanExam = {
  _id: Types.ObjectId;
  listeningAudioMediaId?: IExam["listeningAudioMediaId"];
  sections?: IExam["sections"];
  postSubmissionResources?: IExam["postSubmissionResources"];
  richMediaIds?: Types.ObjectId[];
};

type LeanQuestion = {
  _id: Types.ObjectId;
  instructionsDoc?: IQuestion["instructionsDoc"];
  config?: IQuestion["config"];
  questions?: IQuestion["questions"];
  richMediaIds?: Types.ObjectId[];
};

export interface BackfillRichMediaIdsResult {
  examsChecked: number;
  examsUpdated: number;
  examsSkipped: number;
  questionsChecked: number;
  questionsUpdated: number;
  questionsSkipped: number;
}

function sameIdSet(
  existing: Types.ObjectId[] | undefined,
  expectedStrings: string[]
): boolean {
  if (!Array.isArray(existing)) return false;
  const existingSorted = [...new Set(existing.map((id) => id.toString()))].sort();
  const expectedSorted = [...new Set(expectedStrings)].sort();
  if (existingSorted.length !== expectedSorted.length) return false;
  return existingSorted.every((val, idx) => val === expectedSorted[idx]);
}

export async function runBackfillRichMediaIds(
  dryRun: boolean
): Promise<BackfillRichMediaIdsResult> {
  console.log(`[backfill-rich-media-ids] Bắt đầu migration (dryRun=${dryRun})...`);

  let examsChecked = 0;
  let examsUpdated = 0;
  let examsSkipped = 0;

  const examCursor = ExamModel.find({}).lean().cursor();
  for await (const exam of examCursor as AsyncIterable<LeanExam>) {
    examsChecked += 1;
    const expectedStrings = collectExamReferencedMediaIds(exam);
    if (!sameIdSet(exam.richMediaIds, expectedStrings)) {
      if (!dryRun) {
        const nextIds = expectedStrings.map((id) => new mongoose.Types.ObjectId(id));
        await ExamModel.updateOne(
          { _id: exam._id },
          { $set: { richMediaIds: nextIds } }
        );
      }
      examsUpdated += 1;
    } else {
      examsSkipped += 1;
    }
  }

  let questionsChecked = 0;
  let questionsUpdated = 0;
  let questionsSkipped = 0;

  const questionCursor = QuestionModel.find({}).lean().cursor();
  for await (const question of questionCursor as AsyncIterable<LeanQuestion>) {
    questionsChecked += 1;
    const expectedObjectIds = collectQuestionRichMediaIds({
      instructionsDoc: question.instructionsDoc,
      config: question.config,
      questions: question.questions,
    });
    const expectedStrings = expectedObjectIds.map((id) => id.toString());

    if (!sameIdSet(question.richMediaIds, expectedStrings)) {
      if (!dryRun) {
        await QuestionModel.updateOne(
          { _id: question._id },
          { $set: { richMediaIds: expectedObjectIds } }
        );
      }
      questionsUpdated += 1;
    } else {
      questionsSkipped += 1;
    }
  }

  console.log("[backfill-rich-media-ids] Hoàn thành:");
  console.log(
    `  - Exams: ${examsUpdated} cập nhật, ${examsSkipped} bỏ qua (tổng: ${examsChecked})`
  );
  console.log(
    `  - Questions: ${questionsUpdated} cập nhật, ${questionsSkipped} bỏ qua (tổng: ${questionsChecked})`
  );

  return {
    examsChecked,
    examsUpdated,
    examsSkipped,
    questionsChecked,
    questionsUpdated,
    questionsSkipped,
  };
}

async function main(): Promise<void> {
  const isDryRun =
    process.argv.includes("--dry-run") ||
    process.argv.includes("--dryRun") ||
    process.env.npm_config_dry_run === "true";

  await connectDB();
  try {
    await runBackfillRichMediaIds(isDryRun);
    let coursesChecked = 0;
    for await (const course of CourseModel.find({ richMediaIds: { $exists: false } })
      .select("descriptionDoc").lean().cursor()) {
      coursesChecked += 1;
      if (!isDryRun) {
        await CourseModel.updateOne(
          { _id: course._id, richMediaIds: { $exists: false } },
          { $set: { richMediaIds: collectRichDocMediaIds(course.descriptionDoc) } },
          { timestamps: false }
        );
      }
    }
    let lessonsChecked = 0;
    for await (const lesson of CourseLessonModel.find({ richMediaIds: { $exists: false } })
      .select("summaryDoc").lean().cursor()) {
      lessonsChecked += 1;
      if (!isDryRun) {
        await CourseLessonModel.updateOne(
          { _id: lesson._id, richMediaIds: { $exists: false } },
          { $set: { richMediaIds: collectRichDocMediaIds(lesson.summaryDoc) } },
          { timestamps: false }
        );
      }
    }
    console.log(`[backfill-rich-media-ids] Khóa học: ${coursesChecked}; bài học: ${lessonsChecked}.`);
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[backfill-rich-media-ids] Thất bại:", error);
    process.exit(1);
  });
}
