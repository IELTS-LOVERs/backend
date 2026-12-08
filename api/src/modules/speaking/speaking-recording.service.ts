import { randomUUID } from "node:crypto";
import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  canGradeAttempt,
  canTeacherViewAttempt,
} from "../../common/utils/attempt-access.util.js";
import { isAttemptScoreHiddenForStudent } from "../../common/utils/score-visibility.util.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { env } from "../../config/env.js";
import {
  minioClient,
  minioPresignClient,
  presignGetObject,
} from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import {
  matchesMagicBytes,
  normalizeUploadedContentType,
  readPartialObjectHeader,
  removeInvalidObjectAndThrow,
} from "../media/media.service.js";
import type { TeacherMode } from "../users/user.model.js";
import {
  SPEAKING_RECORDING_MIME_TYPES,
  SpeakingRecordingModel,
  type ISpeakingRecording,
  type ISpeechActivitySegment,
  type SpeakingRecordingMimeType,
} from "./speaking-recording.model.js";

export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
export const MAX_RECORDING_DURATION_MS = 300_000;
export const LATE_CONFIRM_GRACE_MS = 10 * 60 * 1000;
export const RECORDING_URL_TTL_SECONDS = 15 * 60;
const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const MAGIC_HEADER_BYTES = 64;
const ALLOWED_MIME_SET = new Set<string>(SPEAKING_RECORDING_MIME_TYPES);

export interface PresignSpeakingRecordingInput {
  questionId: string;
  mimeType: string;
  size: number;
  durationMs?: number;
}

export interface ConfirmSpeakingRecordingInput {
  durationMs?: number;
  speechActivity?: ISpeechActivitySegment[];
  select?: boolean;
}

export interface SerializedSpeakingRecording {
  id: string;
  questionId: string;
  part: 1 | 2 | 3;
  take: number;
  durationMs: number;
  speechActivity: ISpeechActivitySegment[];
  isSelected: boolean;
  status: ISpeakingRecording["status"];
  mediaId: string;
}

export function normalizeRecordingMimeType(raw: string): SpeakingRecordingMimeType {
  const normalized = normalizeUploadedContentType(raw);
  if (!normalized || !ALLOWED_MIME_SET.has(normalized)) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Định dạng âm thanh không được hỗ trợ (chỉ hỗ trợ webm, ogg, mp4)."
    );
  }
  return normalized as SpeakingRecordingMimeType;
}

function extensionForMime(mimeType: SpeakingRecordingMimeType): string {
  switch (mimeType) {
    case "audio/webm":
      return "webm";
    case "audio/ogg":
      return "ogg";
    case "audio/mp4":
      return "mp4";
  }
}

export function serializeRecording(
  rec: Pick<
    ISpeakingRecording,
    | "_id"
    | "questionId"
    | "part"
    | "take"
    | "durationMs"
    | "speechActivity"
    | "isSelected"
    | "status"
    | "mediaId"
  >
): SerializedSpeakingRecording {
  return {
    id: rec._id.toString(),
    questionId: rec.questionId.toString(),
    part: rec.part,
    take: rec.take,
    durationMs: rec.durationMs ?? 0,
    speechActivity: rec.speechActivity ?? [],
    isSelected: Boolean(rec.isSelected),
    status: rec.status,
    mediaId: rec.mediaId.toString(),
  };
}

async function syncAttemptAnswer(
  attemptId: Types.ObjectId,
  questionId: Types.ObjectId,
  mediaIdStr: string,
  now: Date
): Promise<void> {
  const updated = await AttemptModel.updateOne(
    { _id: attemptId, "answers.questionId": questionId },
    {
      $set: {
        "answers.$.value": mediaIdStr,
        "answers.$.savedAt": now,
      },
    }
  );
  if (!updated || updated.matchedCount === 0) {
    await AttemptModel.updateOne(
      { _id: attemptId, "answers.questionId": { $ne: questionId } },
      {
        $push: {
          answers: {
            questionId,
            value: mediaIdStr,
            savedAt: now,
          },
        },
      }
    );
  }
}

export async function presignSpeakingRecording(
  attemptId: string,
  studentId: string,
  input: PresignSpeakingRecordingInput
): Promise<{
  recordingId: string;
  mediaId: string;
  uploadUrl: string;
  expiresIn: number;
}> {
  if (!OBJECT_ID_REGEX.test(attemptId) || !OBJECT_ID_REGEX.test(input.questionId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID không hợp lệ.");
  }

  const mimeType = normalizeRecordingMimeType(input.mimeType);
  if (
    !Number.isFinite(input.size) ||
    input.size <= 0 ||
    input.size > MAX_RECORDING_BYTES
  ) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Kích thước file thu âm không hợp lệ (tối đa 25MB)."
    );
  }

  const durationMs = input.durationMs ?? 0;
  if (
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    durationMs > MAX_RECORDING_DURATION_MS
  ) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Thời lượng bản thu âm vượt quá giới hạn cho phép."
    );
  }

  const attempt = await AttemptModel.findById(attemptId);
  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }
  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }
  if (attempt.status !== "in_progress") {
    throw new ConflictError(
      "RECORDING_INVALID",
      "Bài thi đã nộp, không thể tạo bản thu âm mới."
    );
  }
  if (
    !attempt.isUnlimitedTime &&
    attempt.expiresAt &&
    Date.now() > attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000
  ) {
    throw new BadRequestError("EXAM_EXPIRED", "Thời gian làm bài thi đã kết thúc.");
  }

  const exam = (await ExamModel.findById(attempt.examId)
    .select("kind sections")
    .lean()) as unknown as {
    kind?: "mock" | "practice";
    sections?: Array<{
      _id: Types.ObjectId;
      skill?: string;
      part?: number;
      questionGroups?: Array<{
        questions?: Array<{ _id: Types.ObjectId }>;
      }>;
    }>;
  } | null;
  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  let matchedSectionId: Types.ObjectId | null = null;
  let matchedPart: 1 | 2 | 3 | null = null;
  let foundInNonSpeaking = false;

  for (const section of exam.sections ?? []) {
    for (const group of section.questionGroups ?? []) {
      for (const q of group.questions ?? []) {
        if (q._id.toString() === input.questionId) {
          if (section.skill !== "speaking") {
            foundInNonSpeaking = true;
          } else if (section.part === 1 || section.part === 2 || section.part === 3) {
            matchedSectionId = section._id;
            matchedPart = section.part;
          }
        }
      }
    }
  }

  if (foundInNonSpeaking || !matchedSectionId || !matchedPart) {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Câu hỏi không thuộc phần thi Speaking hợp lệ."
    );
  }

  const questionObjId = new mongoose.Types.ObjectId(input.questionId);
  const isMock = (attempt.examKind ?? exam.kind ?? "mock") === "mock";

  if (isMock) {
    const activePendingCutoff = new Date(
      Date.now() - RECORDING_URL_TTL_SECONDS * 1000
    );
    const hasAnswer = (attempt.answers ?? []).some(
      (a) => a.questionId.toString() === input.questionId && a.value.trim().length > 0
    );
    const hasUploadedOrPending = hasAnswer
      ? true
      : Boolean(
          await SpeakingRecordingModel.exists({
            attemptId: attempt._id,
            questionId: questionObjId,
            $or: [
              { status: "uploaded" },
              { status: "pending", presignedAt: { $gte: activePendingCutoff } },
            ],
          })
        );
    if (hasUploadedOrPending) {
      throw new ConflictError(
        "RECORDING_INVALID",
        "Bài thi thật chỉ được ghi âm một lần cho mỗi câu hỏi."
      );
    }
  }

  const latest = (await SpeakingRecordingModel.findOne({
    attemptId: attempt._id,
    questionId: questionObjId,
  })
    .sort({ take: -1 })
    .select("take")
    .lean()) as { take?: number } | null;

  const take = (latest?.take ?? 0) + 1;
  const ext = extensionForMime(mimeType);
  const key = `recordings/${studentId}/${attemptId}/${input.questionId}/${randomUUID()}.${ext}`;
  const now = new Date();

  const media = await MediaModel.create({
    bucket: env.MINIO_BUCKET,
    key,
    originalName: `speaking-part-${matchedPart}-take-${take}.${ext}`,
    mimeType,
    size: input.size,
    type: "audio",
    status: "pending",
    uploadedBy: new mongoose.Types.ObjectId(studentId),
  });

  let uploadUrl: string;
  let recording: { _id: Types.ObjectId };
  try {
    [uploadUrl, recording] = await Promise.all([
      minioPresignClient.presignedPutObject(
        env.MINIO_BUCKET,
        key,
        RECORDING_URL_TTL_SECONDS
      ),
      SpeakingRecordingModel.create({
        attemptId: attempt._id,
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: attempt.examId,
        sectionId: matchedSectionId,
        questionId: questionObjId,
        part: matchedPart,
        take,
        isSelected: false,
        mediaId: media._id,
        mimeType,
        durationMs,
        speechActivity: [],
        status: "pending",
        presignedAt: now,
      }),
    ]);
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      throw new ConflictError(
        "RECORDING_INVALID",
        "Bài thi thật chỉ được ghi âm một lần cho mỗi câu hỏi."
      );
    }
    throw err;
  }

  return {
    recordingId: recording._id.toString(),
    mediaId: media._id.toString(),
    uploadUrl,
    expiresIn: RECORDING_URL_TTL_SECONDS,
  };
}

export async function confirmSpeakingRecording(
  attemptId: string,
  recordingId: string,
  studentId: string,
  input: ConfirmSpeakingRecordingInput
): Promise<{
  recording: SerializedSpeakingRecording;
  answerSaved: boolean;
}> {
  if (!OBJECT_ID_REGEX.test(attemptId) || !OBJECT_ID_REGEX.test(recordingId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId);
  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }
  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }

  const recording = await SpeakingRecordingModel.findOne({
    _id: recordingId,
    attemptId: attempt._id,
  });
  if (!recording) {
    throw new NotFoundError("Bản thu âm không tồn tại.");
  }
  if (recording.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bản thu âm này."
    );
  }
  if (recording.status === "discarded") {
    throw new ConflictError("RECORDING_INVALID", "Bản thu âm đã bị hủy.");
  }

  const now = new Date();
  const isInProgress = attempt.status === "in_progress";
  const isWithinLateWindow =
    (attempt.status === "submitted" || attempt.status === "expired") &&
    Boolean(attempt.submittedAt) &&
    recording.presignedAt.getTime() <= attempt.submittedAt!.getTime() &&
    now.getTime() <= attempt.submittedAt!.getTime() + LATE_CONFIRM_GRACE_MS;

  if (!isInProgress && !isWithinLateWindow) {
    throw new ConflictError(
      "RECORDING_INVALID",
      "Bài thi đã nộp hoặc hết cửa sổ 10 phút xác nhận bản thu âm."
    );
  }

  const isMock = (attempt.examKind ?? "mock") === "mock";
  if (isMock) {
    const duplicate = await SpeakingRecordingModel.exists({
      attemptId: attempt._id,
      questionId: recording.questionId,
      status: "uploaded",
      _id: { $ne: recording._id },
    });
    if (duplicate) {
      throw new ConflictError(
        "RECORDING_INVALID",
        "Bài thi thật chỉ được ghi âm một lần cho mỗi câu hỏi."
      );
    }
  }

  const media = await MediaModel.findById(recording.mediaId);
  if (!media) {
    throw new NotFoundError("Media không tồn tại.");
  }

  let stat: { size?: number; metaData?: Record<string, unknown> };
  try {
    stat = await minioClient.statObject(env.MINIO_BUCKET, media.key);
  } catch {
    throw new BadRequestError(
      "MEDIA_NOT_UPLOADED",
      "File thu âm chưa được upload lên MinIO."
    );
  }

  if (
    typeof stat.size !== "number" ||
    !Number.isFinite(stat.size) ||
    stat.size <= 0 ||
    stat.size > MAX_RECORDING_BYTES
  ) {
    await removeInvalidObjectAndThrow(
      media.key,
      "Kích thước file thu âm không hợp lệ (tối đa 25MB)."
    );
  }

  const uploadedMime = normalizeUploadedContentType(stat.metaData?.["content-type"]);
  if (uploadedMime !== null && uploadedMime !== media.mimeType) {
    await removeInvalidObjectAndThrow(
      media.key,
      "Định dạng Content-Type của file thu âm không khớp."
    );
  }

  let headerBytes: Buffer;
  try {
    headerBytes = await readPartialObjectHeader(media.key, MAGIC_HEADER_BYTES);
  } catch {
    return removeInvalidObjectAndThrow(
      media.key,
      "Không thể kiểm tra nội dung file thu âm đã tải lên."
    );
  }

  if (!matchesMagicBytes(media.mimeType, headerBytes)) {
    await removeInvalidObjectAndThrow(
      media.key,
      "Nội dung file thu âm không khớp với định dạng cho phép."
    );
  }

  media.size = stat.size as number;
  media.status = "confirmed";
  await media.save();

  recording.status = "uploaded";
  recording.confirmedAt = now;
  if (input.durationMs !== undefined) {
    recording.durationMs = input.durationMs;
  }
  if (input.speechActivity !== undefined) {
    recording.speechActivity = input.speechActivity;
  }

  const shouldSelect = isMock ? true : input.select !== false;
  if (shouldSelect) {
    if (!isMock) {
      await SpeakingRecordingModel.updateMany(
        {
          attemptId: attempt._id,
          questionId: recording.questionId,
          isSelected: true,
          _id: { $ne: recording._id },
        },
        { $set: { isSelected: false } }
      );
    }
    if (typeof (recording as unknown as { set?: (k: string, v: unknown) => void }).set === "function") {
      (recording as unknown as { set: (k: string, v: unknown) => void }).set("isSelected", true);
    } else {
      (recording as unknown as { isSelected: boolean }).isSelected = true;
    }
  }

  try {
    await recording.save();
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      throw new ConflictError(
        "RECORDING_INVALID",
        "Bài thi thật chỉ được ghi âm một lần cho mỗi câu hỏi."
      );
    }
    throw err;
  }

  if (shouldSelect) {
    const mediaIdStr = media._id.toString();
    await syncAttemptAnswer(attempt._id, recording.questionId, mediaIdStr, now);
    if (!isInProgress) {
      await AttemptModel.updateOne(
        {
          _id: attempt._id,
          resultDetails: {
            $elemMatch: {
              questionId: recording.questionId,
              $or: [
                { studentAnswer: null },
                { studentAnswer: "" },
                { studentAnswer: { $exists: false } },
              ],
            },
          },
        },
        { $set: { "resultDetails.$.studentAnswer": mediaIdStr } }
      );
    }
  }

  const plainRecording =
    typeof (recording as unknown as { toObject?: () => ISpeakingRecording }).toObject ===
    "function"
      ? (recording as unknown as { toObject: () => ISpeakingRecording }).toObject()
      : (recording as unknown as ISpeakingRecording);

  return {
    recording: serializeRecording(plainRecording),
    answerSaved: shouldSelect,
  };
}

export async function selectSpeakingRecording(
  attemptId: string,
  recordingId: string,
  studentId: string
): Promise<{ recording: SerializedSpeakingRecording }> {
  if (!OBJECT_ID_REGEX.test(attemptId) || !OBJECT_ID_REGEX.test(recordingId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId);
  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }
  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }
  if (attempt.examKind !== "practice" || attempt.status !== "in_progress") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Chỉ được chọn bản thu âm trong bài tự luyện đang thực hiện."
    );
  }

  const recording = await SpeakingRecordingModel.findOne({
    _id: recordingId,
    attemptId: attempt._id,
  });
  if (!recording) {
    throw new NotFoundError("Bản thu âm không tồn tại.");
  }
  if (recording.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bản thu âm này."
    );
  }
  if (recording.status !== "uploaded") {
    throw new BadRequestError(
      "RECORDING_INVALID",
      "Chỉ có thể chọn bản thu âm đã tải lên hoàn tất."
    );
  }

  await SpeakingRecordingModel.updateMany(
    {
      attemptId: attempt._id,
      questionId: recording.questionId,
      isSelected: true,
      _id: { $ne: recording._id },
    },
    { $set: { isSelected: false } }
  );

  const updated = (await SpeakingRecordingModel.findOneAndUpdate(
    { _id: recording._id, attemptId: attempt._id, status: "uploaded" },
    { $set: { isSelected: true } },
    { returnDocument: "after" }
  )) as (ISpeakingRecording & { toObject?: () => ISpeakingRecording }) | null;

  if (!updated) {
    throw new NotFoundError("Bản thu âm không tồn tại.");
  }

  await syncAttemptAnswer(
    attempt._id,
    recording.questionId,
    recording.mediaId.toString(),
    new Date()
  );

  const plainUpdated =
    typeof updated.toObject === "function" ? updated.toObject() : updated;

  return { recording: serializeRecording(plainUpdated) };
}

export async function listAttemptRecordings(
  attemptId: string,
  actor: { id: string; role: string; teacherMode?: TeacherMode }
): Promise<{
  items: Array<{
    id: string;
    questionId: string;
    part: 1 | 2 | 3;
    take: number;
    durationMs: number;
    speechActivity: ISpeechActivitySegment[];
    isSelected: boolean;
    status: ISpeakingRecording["status"];
    mediaId: string;
    url: string | null;
  }>;
}> {
  if (!OBJECT_ID_REGEX.test(attemptId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const attempt = await AttemptModel.findById(attemptId).populate([
    { path: "assignmentId", select: "showScoreAfterSubmit teacherId classId" },
    { path: "examId", select: "createdBy purpose" },
  ]);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  const studentOwnerId = attempt.studentId.toString();

  if (actor.role === "student") {
    if (studentOwnerId !== actor.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }
    const assignment = attempt.assignmentId as unknown as {
      showScoreAfterSubmit?: boolean;
    } | null;
    if (
      (attempt.status === "submitted" || attempt.status === "expired") &&
      (await isAttemptScoreHiddenForStudent(attempt, assignment))
    ) {
      throw new ForbiddenError(
        "SCORE_HIDDEN",
        "Kết quả và bản ghi âm đang được ẩn theo cài đặt bài tập."
      );
    }
  } else {
    const canView =
      (await canGradeAttempt(attempt, actor, "speaking")) ||
      (await canTeacherViewAttempt(attempt, actor.id, actor.role, actor.teacherMode, "speaking")) ||
      (await canStaffViewStudent(actor, studentOwnerId));
    if (!canView) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem bản thu âm của bài làm này."
      );
    }
  }

  const rows = (await SpeakingRecordingModel.find({
    attemptId: attempt._id,
    status: "uploaded",
  })
    .sort({ part: 1, questionId: 1, take: 1 })
    .lean()) as unknown as Array<
    Pick<
      ISpeakingRecording,
      | "_id"
      | "questionId"
      | "part"
      | "take"
      | "durationMs"
      | "speechActivity"
      | "isSelected"
      | "status"
      | "mediaId"
    >
  >;

  const mediaIds = [...new Set(rows.map((r) => r.mediaId.toString()))];
  const mediaDocs =
    mediaIds.length > 0
      ? ((await MediaModel.find({
          _id: { $in: mediaIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("key")
          .lean()) as unknown as Array<{ _id: Types.ObjectId; key?: string }>)
      : [];
  const keyByMediaId = new Map(
    mediaDocs.map((m) => [m._id.toString(), m.key ?? ""])
  );

  const items = await Promise.all(
    rows.map(async (row) => {
      const key = keyByMediaId.get(row.mediaId.toString());
      const url = key
        ? await presignGetObject(key, RECORDING_URL_TTL_SECONDS)
        : null;
      return {
        ...serializeRecording(row),
        url,
      };
    })
  );

  return { items };
}
