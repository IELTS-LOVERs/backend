import { createHash, randomUUID } from "node:crypto";
import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { assertCanGradeAttempt } from "../../common/utils/attempt-access.util.js";
import { normalizeEssayText } from "../../common/utils/essay-text.util.js";
import { assertAttemptScoreVisible } from "../../common/utils/score-visibility.util.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import {
  MAX_REVISION_SUGGESTIONS,
  WritingRevisionModel,
  type IWritingRevision,
  type IWritingSuggestion,
  type SuggestionResolverRole,
} from "./writing-revision.model.js";
import {
  applyTextReplacementSuggestion,
  assertRevisionInvariants,
  createInitialSuggestDoc,
  type SuggestDoc,
  type SuggestInlineNode,
  type SuggestMark,
  type SuggestParagraphNode,
} from "./writing-revision.util.js";
import type {
  ImportAiSuggestionsBody,
  ResolveWritingSuggestionBody,
  UpdateWritingRevisionBody,
} from "./writing-revision.validation.js";

export interface WritingRevisionActor {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface SerializedWritingSuggestion {
  sid: string;
  kind: IWritingSuggestion["kind"];
  authorId: string;
  authorRole: IWritingSuggestion["authorRole"];
  authorName: string;
  comment?: string;
  status: IWritingSuggestion["status"];
  createdAt: Date;
  resolvedBy?: string;
  resolvedRole?: SuggestionResolverRole;
  resolvedAt?: Date;
  aiErrorCategory?: string;
}

export interface SerializedWritingRevision {
  id?: string;
  attemptId: string;
  questionId: string;
  task: 1 | 2;
  studentId: string;
  baseText: string;
  baseHash: string;
  docJson: Record<string, unknown>;
  suggestions: SerializedWritingSuggestion[];
  version: number;
  publishedToStudent: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface GetWritingRevisionsResult {
  task1: SerializedWritingRevision | null;
  task2: SerializedWritingRevision | null;
  items: SerializedWritingRevision[];
}

export interface ExtractedWritingTask {
  task: 1 | 2;
  questionId: Types.ObjectId;
  rawAnswer: string;
  baseText: string;
  baseHash: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function extractRefId(ref: unknown): string {
  if (!ref) return "";
  if (typeof ref === "object" && "_id" in ref) {
    const id = (ref as { _id?: unknown })._id;
    return id ? String(id) : "";
  }
  return String(ref);
}

function serializeSuggestion(s: IWritingSuggestion): SerializedWritingSuggestion {
  return {
    sid: s.sid,
    kind: s.kind,
    authorId: s.authorId.toString(),
    authorRole: s.authorRole,
    authorName: s.authorName,
    ...(s.comment !== undefined ? { comment: s.comment } : {}),
    status: s.status,
    createdAt: s.createdAt,
    ...(s.resolvedBy ? { resolvedBy: s.resolvedBy.toString() } : {}),
    ...(s.resolvedRole ? { resolvedRole: s.resolvedRole } : {}),
    ...(s.resolvedAt ? { resolvedAt: s.resolvedAt } : {}),
    ...(s.aiErrorCategory !== undefined ? { aiErrorCategory: s.aiErrorCategory } : {}),
  };
}

export function serializeWritingRevision(
  doc: Pick<
    IWritingRevision,
    | "attemptId"
    | "questionId"
    | "task"
    | "studentId"
    | "baseText"
    | "baseHash"
    | "docJson"
    | "suggestions"
    | "version"
    | "publishedToStudent"
  > & { _id?: Types.ObjectId; createdAt?: Date; updatedAt?: Date }
): SerializedWritingRevision {
  return {
    ...(doc._id ? { id: doc._id.toString() } : {}),
    attemptId: doc.attemptId.toString(),
    questionId: doc.questionId.toString(),
    task: doc.task,
    studentId: doc.studentId.toString(),
    baseText: doc.baseText,
    baseHash: doc.baseHash,
    docJson: doc.docJson,
    suggestions: (doc.suggestions ?? []).map(serializeSuggestion),
    version: doc.version,
    publishedToStudent: Boolean(doc.publishedToStudent),
    ...(doc.createdAt ? { createdAt: doc.createdAt } : {}),
    ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
  };
}

function stripHiddenMarksFromDoc(
  docJson: Record<string, unknown>,
  hiddenSids: Set<string>
): Record<string, unknown> {
  if (hiddenSids.size === 0) return docJson;
  const rawDoc = docJson as unknown as SuggestDoc;
  if (!rawDoc || rawDoc.type !== "doc" || !Array.isArray(rawDoc.content)) {
    return docJson;
  }

  const nextContent: SuggestParagraphNode[] = rawDoc.content.map((para) => {
    if (!para || para.type !== "paragraph") return para;
    const nextChildren: SuggestInlineNode[] = [];

    for (const child of para.content ?? []) {
      if (!child) continue;
      const marks = Array.isArray(child.marks) ? child.marks : [];
      const hasHiddenInsert = marks.some(
        (m) =>
          m.type === "suggestionInsert" &&
          typeof m.attrs?.sid === "string" &&
          hiddenSids.has(m.attrs.sid)
      );
      if (hasHiddenInsert) {
        continue;
      }

      const remainingMarks: SuggestMark[] = marks.filter(
        (m) => !(typeof m.attrs?.sid === "string" && hiddenSids.has(m.attrs.sid))
      );

      if (child.type === "text") {
        nextChildren.push({
          type: "text",
          text: child.text,
          ...(remainingMarks.length > 0 ? { marks: remainingMarks } : {}),
        });
      } else {
        nextChildren.push({
          type: "hardBreak",
          ...(remainingMarks.length > 0 ? { marks: remainingMarks } : {}),
        });
      }
    }

    return {
      ...para,
      content: nextChildren,
    };
  });

  return {
    type: "doc",
    content: nextContent,
  };
}

function filterRevisionForStudent(rev: SerializedWritingRevision): SerializedWritingRevision {
  const hiddenAiSids = new Set(
    rev.suggestions
      .filter((s) => s.authorRole === "ai" && s.status === "pending")
      .map((s) => s.sid)
  );
  if (hiddenAiSids.size === 0) {
    return rev;
  }
  return {
    ...rev,
    docJson: stripHiddenMarksFromDoc(rev.docJson, hiddenAiSids),
    suggestions: rev.suggestions.filter((s) => !hiddenAiSids.has(s.sid)),
  };
}

async function extractWritingTasksFromAttempt(attempt: IAttempt): Promise<ExtractedWritingTask[]> {
  const tasks = new Map<1 | 2, ExtractedWritingTask>();

  for (const detail of attempt.resultDetails ?? []) {
    const task: 1 | 2 | null =
      detail.groupType === "writing_task_1"
        ? 1
        : detail.groupType === "writing_task_2"
          ? 2
          : null;
    if (task === null || tasks.has(task)) continue;

    const rawAnswer = detail.studentAnswer ?? "";
    const baseText = normalizeEssayText(rawAnswer);
    tasks.set(task, {
      task,
      questionId: detail.questionId,
      rawAnswer,
      baseText,
      baseHash: sha256Hex(baseText),
    });
  }

  if (tasks.size === 0) {
    const examIdRef = extractRefId(attempt.examId);
    if (examIdRef && mongoose.isValidObjectId(examIdRef)) {
      const exam = (await ExamModel.findById(examIdRef).select("sections").lean()) as {
        sections?: Array<{
          questionGroups?: Array<{
            groupType?: string;
            questions?: Array<{ _id: Types.ObjectId }>;
          }>;
        }>;
      } | null;

      for (const section of exam?.sections ?? []) {
        for (const group of section.questionGroups ?? []) {
          const task: 1 | 2 | null =
            group.groupType === "writing_task_1"
              ? 1
              : group.groupType === "writing_task_2"
                ? 2
                : null;
          if (task === null || tasks.has(task)) continue;
          const firstQ = group.questions?.[0];
          if (!firstQ) continue;
          const answer = (attempt.answers ?? []).find(
            (a) => a.questionId.toString() === firstQ._id.toString()
          );
          const rawAnswer = answer?.value ?? "";
          const baseText = normalizeEssayText(rawAnswer);
          tasks.set(task, {
            task,
            questionId: firstQ._id,
            rawAnswer,
            baseText,
            baseHash: sha256Hex(baseText),
          });
        }
      }
    }
  }

  return [...tasks.values()].sort((a, b) => a.task - b.task);
}

async function loadSubmittedAttempt(attemptId: string): Promise<IAttempt> {
  if (!mongoose.isValidObjectId(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "examId", select: "title createdBy purpose" },
    { path: "assignmentId", select: "teacherId classId showScoreAfterSubmit" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  return attempt;
}

async function assertNoOtherTeacherClaim(attemptId: Types.ObjectId, teacherId: string): Promise<void> {
  const activeClaim = await GradingClaimModel.findOne({
    attemptId,
    kind: "writing",
    expiresAt: { $gt: new Date() },
  }).lean();

  if (activeClaim && activeClaim.teacherId.toString() !== teacherId) {
    throw new ConflictError(
      "CONFLICT",
      `Bài làm đang được chấm bởi ${activeClaim.teacherName}.`
    );
  }
}

async function resolveActorDisplayName(actor: WritingRevisionActor): Promise<string> {
  if (mongoose.connection.readyState !== 1) {
    return actor.role === "admin" ? "Quản trị viên" : "Giáo viên";
  }
  const userDoc = (await UserModel.findById(actor.id)
    .select("fullName email")
    .lean()) as { fullName?: string; email?: string } | null;
  return (
    userDoc?.fullName?.trim() ||
    userDoc?.email?.trim() ||
    (actor.role === "admin" ? "Quản trị viên" : "Giáo viên")
  );
}

function buildBaselineRevision(
  attempt: IAttempt,
  taskInfo: ExtractedWritingTask
): SerializedWritingRevision {
  return {
    attemptId: attempt._id.toString(),
    questionId: taskInfo.questionId.toString(),
    task: taskInfo.task,
    studentId: extractRefId(attempt.studentId),
    baseText: taskInfo.baseText,
    baseHash: taskInfo.baseHash,
    docJson: createInitialSuggestDoc(taskInfo.baseText) as unknown as Record<string, unknown>,
    suggestions: [],
    version: 0,
    publishedToStudent: false,
  };
}

export async function getWritingRevisions(
  attemptId: string,
  actor: WritingRevisionActor
): Promise<GetWritingRevisionsResult> {
  const attempt = await loadSubmittedAttempt(attemptId);
  const studentOwnerId = extractRefId(attempt.studentId);

  if (actor.role === "student") {
    if (studentOwnerId !== actor.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }
    await assertAttemptScoreVisible(attempt, actor);

    const docs = await WritingRevisionModel.find({
      attemptId: attempt._id,
      publishedToStudent: true,
    })
      .sort({ task: 1 })
      .lean();

    const items = docs
      .filter((d) => d.publishedToStudent === true)
      .map((d) => filterRevisionForStudent(serializeWritingRevision(d)));
    const task1 = items.find((i) => i.task === 1) ?? null;
    const task2 = items.find((i) => i.task === 2) ?? null;
    return { task1, task2, items };
  }

  await assertCanGradeAttempt(
    attempt,
    { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
    "writing"
  );

  const [persistedDocs, extractedTasks] = await Promise.all([
    WritingRevisionModel.find({ attemptId: attempt._id }).sort({ task: 1 }).lean(),
    extractWritingTasksFromAttempt(attempt),
  ]);

  const byTask = new Map<1 | 2, SerializedWritingRevision>();
  for (const doc of persistedDocs) {
    byTask.set(doc.task, serializeWritingRevision(doc));
  }
  for (const taskInfo of extractedTasks) {
    if (!byTask.has(taskInfo.task)) {
      byTask.set(taskInfo.task, buildBaselineRevision(attempt, taskInfo));
    }
  }

  const task1 = byTask.get(1) ?? null;
  const task2 = byTask.get(2) ?? null;
  const items = [task1, task2].filter((x): x is SerializedWritingRevision => x !== null);
  return { task1, task2, items };
}

export async function updateWritingRevision(
  attemptId: string,
  task: 1 | 2,
  body: UpdateWritingRevisionBody,
  actor: WritingRevisionActor
): Promise<SerializedWritingRevision> {
  const attempt = await loadSubmittedAttempt(attemptId);
  await assertCanGradeAttempt(
    attempt,
    { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
    "writing"
  );
  await assertNoOtherTeacherClaim(attempt._id, actor.id);

  const extractedTasks = await extractWritingTasksFromAttempt(attempt);
  const taskInfo = extractedTasks.find((t) => t.task === task);
  if (!taskInfo) {
    throw new NotFoundError(`Bài làm không có nội dung Writing Task ${task}.`);
  }

  assertRevisionInvariants({
    docJson: body.docJson,
    baseText: taskInfo.baseText,
    suggestions: body.suggestions,
  });

  const actorName = await resolveActorDisplayName(actor);
  const actorObjId = new mongoose.Types.ObjectId(actor.id);
  const now = new Date();
  const normalizedSuggestions: IWritingSuggestion[] = body.suggestions.map((s) => ({
    sid: s.sid.trim(),
    kind: s.kind,
    authorId: s.authorId ? new mongoose.Types.ObjectId(s.authorId) : actorObjId,
    authorRole: s.authorRole ?? (actor.role === "admin" ? "admin" : "teacher"),
    authorName: s.authorName?.trim() || actorName,
    ...(s.comment !== undefined ? { comment: s.comment } : {}),
    status: s.status,
    createdAt: s.createdAt ? new Date(s.createdAt) : now,
    ...(s.resolvedBy ? { resolvedBy: new mongoose.Types.ObjectId(s.resolvedBy) } : {}),
    ...(s.resolvedRole ? { resolvedRole: s.resolvedRole } : {}),
    ...(s.resolvedAt ? { resolvedAt: new Date(s.resolvedAt) } : {}),
    ...(s.aiErrorCategory !== undefined ? { aiErrorCategory: s.aiErrorCategory } : {}),
  }));

  if (body.baseVersion === 0) {
    const existing = await WritingRevisionModel.findOne({
      attemptId: attempt._id,
      task,
    }).lean();
    if (existing) {
      throw new ConflictError(
        "REVISION_CONFLICT",
        "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
      );
    }

    try {
      const created = await WritingRevisionModel.create({
        attemptId: attempt._id,
        questionId: taskInfo.questionId,
        task,
        studentId: new mongoose.Types.ObjectId(extractRefId(attempt.studentId)),
        baseText: taskInfo.baseText,
        baseHash: taskInfo.baseHash,
        docJson: body.docJson,
        suggestions: normalizedSuggestions,
        version: 1,
        publishedToStudent: body.publishedToStudent ?? false,
      });
      return serializeWritingRevision(created);
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictError(
          "REVISION_CONFLICT",
          "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
        );
      }
      throw err;
    }
  }

  const updated = await WritingRevisionModel.findOneAndUpdate(
    {
      attemptId: attempt._id,
      task,
      version: body.baseVersion,
    },
    {
      $set: {
        docJson: body.docJson,
        suggestions: normalizedSuggestions,
        ...(body.publishedToStudent !== undefined
          ? { publishedToStudent: body.publishedToStudent }
          : {}),
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    throw new ConflictError(
      "REVISION_CONFLICT",
      "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
    );
  }

  return serializeWritingRevision(updated);
}

export async function resolveWritingSuggestion(
  attemptId: string,
  task: 1 | 2,
  body: ResolveWritingSuggestionBody,
  actor: WritingRevisionActor
): Promise<{
  suggestion: SerializedWritingSuggestion;
  version: number;
  docJson: Record<string, unknown>;
  suggestions: SerializedWritingSuggestion[];
}> {
  const attempt = await loadSubmittedAttempt(attemptId);
  const studentOwnerId = extractRefId(attempt.studentId);
  const isStudent = actor.role === "student";

  if (isStudent) {
    if (studentOwnerId !== actor.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }
    await assertAttemptScoreVisible(attempt, actor);
    if (body.action === "reopen") {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học viên không có quyền mở lại đề xuất sửa."
      );
    }
    const activeClaim = await GradingClaimModel.findOne({
      attemptId: attempt._id,
      kind: "writing",
      expiresAt: { $gt: new Date() },
    }).lean();
    if (activeClaim) {
      throw new ConflictError(
        "CONFLICT",
        "Giáo viên đang chỉnh sửa bài viết này, vui lòng thử lại sau."
      );
    }
  } else {
    await assertCanGradeAttempt(
      attempt,
      { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
      "writing"
    );
    await assertNoOtherTeacherClaim(attempt._id, actor.id);
  }

  const revision = await WritingRevisionModel.findOne({
    attemptId: attempt._id,
    task,
    ...(isStudent ? { publishedToStudent: true } : {}),
  }).lean();

  if (!revision) {
    throw new NotFoundError("Không tìm thấy bài sửa cho Task này.");
  }

  const targetIndex = (revision.suggestions ?? []).findIndex((s) => s.sid === body.sid);
  if (targetIndex === -1) {
    throw new NotFoundError("Không tìm thấy đề xuất sửa.");
  }

  const target = revision.suggestions[targetIndex];
  if (isStudent) {
    if (target.authorRole === "ai" && target.status === "pending") {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Đề xuất AI chưa được giáo viên duyệt."
      );
    }
    if (target.status !== "pending") {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Chỉ có thể chấp nhận hoặc từ chối đề xuất đang chờ xử lý."
      );
    }
  }

  const now = new Date();
  const resolverRole: SuggestionResolverRole = isStudent
    ? "student"
    : actor.role === "admin"
      ? "admin"
      : "teacher";
  const resolverObjId = new mongoose.Types.ObjectId(actor.id);

  const nextSuggestions: IWritingSuggestion[] = revision.suggestions.map((s, idx) => {
    if (idx !== targetIndex) return s;
    if (body.action === "reopen") {
      return {
        sid: s.sid,
        kind: s.kind,
        authorId: s.authorId,
        authorRole: s.authorRole,
        authorName: s.authorName,
        ...(s.comment !== undefined ? { comment: s.comment } : {}),
        status: "pending",
        createdAt: s.createdAt,
        ...(s.aiErrorCategory !== undefined ? { aiErrorCategory: s.aiErrorCategory } : {}),
      };
    }
    return {
      ...s,
      status: body.action === "accept" ? "accepted" : "rejected",
      resolvedBy: resolverObjId,
      resolvedRole: resolverRole,
      resolvedAt: now,
    };
  });

  assertRevisionInvariants({
    docJson: revision.docJson,
    baseText: revision.baseText,
    suggestions: nextSuggestions,
  });

  const updated = await WritingRevisionModel.findOneAndUpdate(
    {
      attemptId: attempt._id,
      task,
      version: revision.version,
    },
    {
      $set: { suggestions: nextSuggestions },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    throw new ConflictError(
      "REVISION_CONFLICT",
      "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
    );
  }

  const serialized = serializeWritingRevision(updated);
  const viewPayload = isStudent ? filterRevisionForStudent(serialized) : serialized;
  const resolvedSuggestion = viewPayload.suggestions.find((s) => s.sid === body.sid);

  if (!resolvedSuggestion) {
    throw new NotFoundError("Không tìm thấy đề xuất sửa sau khi cập nhật.");
  }

  return {
    suggestion: resolvedSuggestion,
    version: viewPayload.version,
    docJson: viewPayload.docJson,
    suggestions: viewPayload.suggestions,
  };
}

export async function importAiSuggestions(
  attemptId: string,
  task: 1 | 2,
  body: ImportAiSuggestionsBody,
  actor: WritingRevisionActor
): Promise<{
  added: number;
  version: number;
  docJson: Record<string, unknown>;
  suggestions: SerializedWritingSuggestion[];
}> {
  const attempt = await loadSubmittedAttempt(attemptId);
  await assertCanGradeAttempt(
    attempt,
    { id: actor.id, role: actor.role, teacherMode: actor.teacherMode ?? "full" },
    "writing"
  );
  await assertNoOtherTeacherClaim(attempt._id, actor.id);

  const feedback = await AiWritingFeedbackModel.findOne({ attemptId: attempt._id }).lean();
  if (!feedback || feedback.status !== "succeeded") {
    throw new NotFoundError("Chưa có kết quả chấm AI hoàn chỉnh cho bài làm này.");
  }

  const taskFeedback = (feedback.tasks ?? []).find((t) => t.task === task);
  if (!taskFeedback) {
    throw new NotFoundError(`Không tìm thấy kết quả AI cho Task ${task}.`);
  }

  const extractedTasks = await extractWritingTasksFromAttempt(attempt);
  const taskInfo = extractedTasks.find((t) => t.task === task);
  if (!taskInfo) {
    throw new NotFoundError(`Bài làm không có nội dung Writing Task ${task}.`);
  }

  const existing = await WritingRevisionModel.findOne({ attemptId: attempt._id, task }).lean();
  let currentDoc: SuggestDoc = existing
    ? (existing.docJson as unknown as SuggestDoc)
    : createInitialSuggestDoc(taskInfo.baseText);
  const currentSuggestions: IWritingSuggestion[] = existing ? [...(existing.suggestions ?? [])] : [];
  const baseVersion = existing?.version ?? 0;

  const allErrors = taskFeedback.errors ?? [];
  const selectedIndexes = body.errorIndexes?.length
    ? [...new Set(body.errorIndexes)].filter((idx) => idx >= 0 && idx < allErrors.length)
    : allErrors.map((_, idx) => idx);

  const actorObjId = new mongoose.Types.ObjectId(actor.id);
  const now = new Date();
  let added = 0;

  for (const idx of selectedIndexes) {
    if (currentSuggestions.length >= MAX_REVISION_SUGGESTIONS) break;
    const err = allErrors[idx];
    if (!err || err.unlocated || err.start === null || err.end === null) {
      continue;
    }

    const sid = `ai-${randomUUID().slice(0, 8)}`;
    const applied = applyTextReplacementSuggestion({
      docJson: currentDoc,
      start: err.start,
      end: err.end,
      replacementText: err.correction ?? "",
      sid,
    });

    if (!applied.applied) {
      continue;
    }

    currentDoc = applied.docJson;
    currentSuggestions.push({
      sid,
      kind: applied.kind,
      authorId: actorObjId,
      authorRole: "ai",
      authorName: "AI Gợi ý",
      comment: err.explanationVi,
      status: "pending",
      createdAt: now,
      aiErrorCategory: err.category,
    });
    added += 1;
  }

  if (added === 0) {
    return {
      added: 0,
      version: baseVersion,
      docJson: currentDoc as unknown as Record<string, unknown>,
      suggestions: currentSuggestions.map(serializeSuggestion),
    };
  }

  assertRevisionInvariants({
    docJson: currentDoc,
    baseText: taskInfo.baseText,
    suggestions: currentSuggestions,
  });

  if (baseVersion === 0) {
    try {
      const created = await WritingRevisionModel.create({
        attemptId: attempt._id,
        questionId: taskInfo.questionId,
        task,
        studentId: new mongoose.Types.ObjectId(extractRefId(attempt.studentId)),
        baseText: taskInfo.baseText,
        baseHash: taskInfo.baseHash,
        docJson: currentDoc as unknown as Record<string, unknown>,
        suggestions: currentSuggestions,
        version: 1,
        publishedToStudent: false,
      });
      const serialized = serializeWritingRevision(created);
      return {
        added,
        version: serialized.version,
        docJson: serialized.docJson,
        suggestions: serialized.suggestions,
      };
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        throw new ConflictError(
          "REVISION_CONFLICT",
          "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
        );
      }
      throw err;
    }
  }

  const updated = await WritingRevisionModel.findOneAndUpdate(
    { attemptId: attempt._id, task, version: baseVersion },
    {
      $set: {
        docJson: currentDoc,
        suggestions: currentSuggestions,
      },
      $inc: { version: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    throw new ConflictError(
      "REVISION_CONFLICT",
      "Bài sửa vừa được cập nhật bởi người khác. Vui lòng tải lại."
    );
  }

  const serialized = serializeWritingRevision(updated);
  return {
    added,
    version: serialized.version,
    docJson: serialized.docJson,
    suggestions: serialized.suggestions,
  };
}
