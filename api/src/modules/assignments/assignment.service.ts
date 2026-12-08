import mongoose, { type Types } from "mongoose";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { AttemptModel, type IAttempt, type IAttemptScores } from "../attempts/attempt.model.js";
import { isHiddenStudentAttempt } from "../attempts/attempt-visibility.util.js";
import { getAssignmentExamAnalytics } from "../analytics/analytics.service.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { ClassModel } from "../classes/class.model.js";
import {
  ExamModel,
  type ExamKind,
  type IExamCurriculum,
  type IExam,
} from "../exams/exam.model.js";
import { examKindFilter } from "../exams/exam.mapper.js";
import { UserModel } from "../users/user.model.js";
import {
  AssignmentModel,
  type AssignmentStatus,
} from "./assignment.model.js";
import {
  aggregateAttemptProgressByAssignment,
  formatAssignmentCsv,
  formatAssignmentProgressResult,
  formatTeacherAssignmentSummary,
  SUBMISSION_STATUS_PRIORITY,
  type AssignmentProgressResult,
  type PopulatedAssignment,
  type SubmissionStatus,
  type TeacherAssignmentSummary,
} from "./assignment-report.js";
import type {
  BulkCreateAssignmentBody,
  CreateAssignmentBody,
  UpdateAssignmentBody,
} from "./assignment.validation.js";
import { notifyUsersBulk } from "../notifications/notification.service.js";

export {
  SUBMISSION_STATUS_PRIORITY,
  type AssignmentProgressResult,
  type AssignmentProgressStudent,
  type SubmissionStatus,
  type TeacherAssignmentOverview,
  type TeacherAssignmentSummary,
} from "./assignment-report.js";

export interface AssignmentSummary {
  id: string;
  examId: string;
  classId: string | null;
  studentId: string | null;
  deadline: Date | null;
  status: AssignmentStatus;
  maxAttempts: number;
  shuffleQuestions: boolean;
  showScoreAfterSubmit: boolean;
}

export interface BulkCreateAssignmentsResult {
  createdCount: number;
  assignments: AssignmentSummary[];
}

export interface MyAssignment {
  showScore?: boolean;
  skills?: string[];
  maxAttempts?: number | null;
  attemptsUsed?: number;
  id: string;
  examId: string;
  examTitle: string;
  durationMinutes: number;
  deadline: Date | null;
  submissionStatus: SubmissionStatus;
  teacherName: string;
  classId: string | null;
  className: string | null;
  attemptId: string | null;
  scores: IAttemptScores | null;
  kind?: ExamKind;
  examKind?: ExamKind;
  type: ExamKind;
  curriculum?: IExamCurriculum;
}

export interface MyAssignmentsFilters {
  classId?: string;
  status?: SubmissionStatus | "all";
  kind?: ExamKind;
  type?: ExamKind | "exam";
}

export interface AssignmentDetail {
  id: string;
  exam: {
    id: string;
    title: string;
    durationMinutes: number;
    status: string;
  } | null;
  class: {
    id: string;
    name: string;
    code: string;
  } | null;
  teacher: {
    id: string;
    fullName: string;
  } | null;
  deadline: Date | null;
  status: AssignmentStatus;
  assignedAt: Date;
}

interface PopulatedExam {
  _id: Types.ObjectId;
  title: string;
  durationMinutes: number;
  type?: ExamKind;
  curriculum?: IExamCurriculum;
}

interface PopulatedTeacher {
  _id: Types.ObjectId;
  fullName: string;
}

interface PopulatedClass {
  _id: Types.ObjectId;
  name: string;
}

interface AttemptStatusDoc {
  status: SubmissionStatus;
  submittedAt?: Date;
  updatedAt?: Date;
  createdAt?: Date;
  suspicious?: boolean;
}

function attemptTimestamp(attempt: AttemptStatusDoc): number {
  const reference = attempt.submittedAt ?? attempt.updatedAt ?? attempt.createdAt;
  return reference ? reference.getTime() : 0;
}

/**
 * Picks the attempt that best represents an assignment entry for the student:
 * an in-progress attempt takes priority so the card can resume it, otherwise the
 * most recently submitted attempt is used to display the score.
 */
export function selectAssignmentAttempt<T extends AttemptStatusDoc>(candidates: T[]): T | null {
  const inProgress = candidates.find((attempt) => attempt.status === "in_progress");
  if (inProgress) return inProgress;

  const terminal = candidates
    .filter((attempt) => attempt.status === "submitted" || attempt.status === "expired")
    .sort((a, b) => {
      const statusDiff =
        (a.status === "submitted" ? 1 : 0) - (b.status === "submitted" ? 1 : 0);
      if (statusDiff !== 0) return -statusDiff;
      return attemptTimestamp(b) - attemptTimestamp(a);
    });

  return terminal[0] ?? null;
}

/**
 * Reduces all attempts of a student into a submission status per assignment/exam,
 * preferring submitted > in_progress > expired.
 */
export function resolveSubmissionStatuses(
  attempts: { assignmentId?: string; examId: string; status: SubmissionStatus }[]
): Map<string, SubmissionStatus> {
  const statuses = new Map<string, SubmissionStatus>();

  for (const attempt of attempts) {
    const current = statuses.get(attempt.examId);

    if (
      current === undefined ||
      SUBMISSION_STATUS_PRIORITY[attempt.status] > SUBMISSION_STATUS_PRIORITY[current]
    ) {
      statuses.set(attempt.examId, attempt.status);
    }

    if (attempt.assignmentId) {
      const currentAssignment = statuses.get(attempt.assignmentId);
      if (
        currentAssignment === undefined ||
        SUBMISSION_STATUS_PRIORITY[attempt.status] > SUBMISSION_STATUS_PRIORITY[currentAssignment]
      ) {
        statuses.set(attempt.assignmentId, attempt.status);
      }
    }
  }

  return statuses;
}

export async function create(
  data: CreateAssignmentBody,
  teacherId: string,
  role: string
): Promise<AssignmentSummary> {
  const exam = await ExamModel.findById(data.examId);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Đề thi chưa được xuất bản.");
  }

  if (exam.purpose === "placement") {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Không thể giao đề kiểm tra đầu vào qua bài tập thông thường."
    );
  }

  if (exam.kind === "practice" && data.allowPractice !== true) {
    throw new BadRequestError(
      "PRACTICE_NOT_ASSIGNABLE",
      "Bài luyện tập được làm tự do, không thể giao như bài tập/đề thi."
    );
  }

  let targetStudentIds: Array<Types.ObjectId | string> = [];

  if (data.classId) {
    const cls = await ClassModel.findById(data.classId);

    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }

    if (role !== "admin" && cls.teacherId.toString() !== teacherId) {
      throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
    }
    targetStudentIds = cls.students ?? [];
  }

  if (data.studentId) {
    const student = await UserModel.findById(data.studentId);

    if (!student || student.role !== "student") {
      throw new NotFoundError("Học sinh không tồn tại.");
    }
    targetStudentIds = [...targetStudentIds, data.studentId];
  }

  const assignment = await AssignmentModel.create({
    examId: new mongoose.Types.ObjectId(data.examId),
    teacherId: new mongoose.Types.ObjectId(teacherId),
    classId: data.classId ? new mongoose.Types.ObjectId(data.classId) : undefined,
    studentId: data.studentId ? new mongoose.Types.ObjectId(data.studentId) : undefined,
    deadline: data.deadline ? new Date(data.deadline) : undefined,
    status: "active",
    maxAttempts: data.maxAttempts,
    shuffleQuestions: data.shuffleQuestions,
    showScoreAfterSubmit: data.showScoreAfterSubmit,
  });

  if (targetStudentIds.length > 0) {
    void notifyUsersBulk(targetStudentIds, {
      type: "assignment_new",
      title: "Bạn có bài tập mới",
      body: `Giáo viên vừa giao bài: ${exam.title ?? "Bài tập mới"}.`,
      linkUrl: "/student/assignments",
      metadata: {
        assignmentId: assignment._id.toString(),
        examId: assignment.examId.toString(),
      },
    });
  }

  return {
    id: assignment._id.toString(),
    examId: assignment.examId.toString(),
    classId: assignment.classId ? assignment.classId.toString() : null,
    studentId: assignment.studentId ? assignment.studentId.toString() : null,
    deadline: assignment.deadline ?? null,
    status: assignment.status,
    maxAttempts: assignment.maxAttempts,
    shuffleQuestions: assignment.shuffleQuestions,
    showScoreAfterSubmit: assignment.showScoreAfterSubmit,
  };
}

export async function bulkCreate(
  data: BulkCreateAssignmentBody,
  teacherId: string,
  role: string
): Promise<BulkCreateAssignmentsResult> {
  const exam = await ExamModel.findById(data.examId);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Đề thi chưa được xuất bản.");
  }

  if (exam.purpose === "placement") {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Không thể giao đề kiểm tra đầu vào qua bài tập thông thường."
    );
  }

  if (exam.kind === "practice" && data.allowPractice !== true) {
    throw new BadRequestError(
      "PRACTICE_NOT_ASSIGNABLE",
      "Bài luyện tập được làm tự do, không thể giao như bài tập/đề thi."
    );
  }

  const uniqueClassIds = Array.from(new Set(data.classIds));
  const classes = (await ClassModel.find({
    _id: { $in: uniqueClassIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("_id teacherId students")
    .lean()) as unknown as Array<{
    _id: Types.ObjectId;
    teacherId: Types.ObjectId;
    students?: Types.ObjectId[];
  }>;

  if (classes.length !== uniqueClassIds.length) {
    throw new NotFoundError("Một hoặc nhiều lớp học không tồn tại.");
  }

  if (role !== "admin") {
    const unauthorized = classes.some((cls) => cls.teacherId.toString() !== teacherId);
    if (unauthorized) {
      throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
    }
  }

  const examObjectId = new mongoose.Types.ObjectId(data.examId);
  const teacherObjectId = new mongoose.Types.ObjectId(teacherId);
  const deadlineDate = data.deadline ? new Date(data.deadline) : undefined;

  const docsToInsert = uniqueClassIds.map((classId) => ({
    examId: examObjectId,
    teacherId: teacherObjectId,
    classId: new mongoose.Types.ObjectId(classId),
    deadline: deadlineDate,
    status: "active" as const,
    maxAttempts: data.maxAttempts,
    shuffleQuestions: data.shuffleQuestions,
    showScoreAfterSubmit: data.showScoreAfterSubmit,
  }));

  const created = await AssignmentModel.insertMany(docsToInsert);
  const allStudentIds = classes.flatMap((cls) => cls.students ?? []);
  if (allStudentIds.length > 0) {
    void notifyUsersBulk(allStudentIds, {
      type: "assignment_new",
      title: "Bạn có bài tập mới",
      body: `Giáo viên vừa giao bài: ${exam.title ?? "Bài tập mới"}.`,
      linkUrl: "/student/assignments",
      metadata: {
        examId: examObjectId.toString(),
      },
    });
  }
  const assignments: AssignmentSummary[] = created.map((assignment) => ({
    id: assignment._id.toString(),
    examId: assignment.examId.toString(),
    classId: assignment.classId ? assignment.classId.toString() : null,
    studentId: assignment.studentId ? assignment.studentId.toString() : null,
    deadline: assignment.deadline ?? null,
    status: assignment.status,
    maxAttempts: assignment.maxAttempts,
    shuffleQuestions: assignment.shuffleQuestions,
    showScoreAfterSubmit: assignment.showScoreAfterSubmit,
  }));

  return {
    createdCount: assignments.length,
    assignments,
  };
}

export async function getAssignmentById(
  assignmentId: string,
  userId: string,
  role: string
): Promise<AssignmentDetail> {
  const assignment = await AssignmentModel.findById(assignmentId)
    .populate("examId", "title durationMinutes status")
    .populate("classId", "name code")
    .populate("teacherId", "fullName");

  if (!assignment) {
    throw new NotFoundError("Bài tập không tồn tại.");
  }

  const teacher = assignment.teacherId as unknown as PopulatedTeacher | null;
  const teacherIdStr =
    teacher && teacher._id ? teacher._id.toString() : assignment.teacherId?.toString();

  if (role !== "admin" && teacherIdStr !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Không có quyền xem bài tập này.");
  }

  const exam = assignment.examId as unknown as {
    _id?: Types.ObjectId;
    title?: string;
    durationMinutes?: number;
    status?: string;
  } | null;
  const cls = assignment.classId as unknown as {
    _id?: Types.ObjectId;
    name?: string;
    code?: string;
  } | null;

  return {
    id: assignment._id.toString(),
    exam:
      exam && exam._id
        ? {
            id: exam._id.toString(),
            title: exam.title ?? "",
            durationMinutes: exam.durationMinutes ?? 0,
            status: exam.status ?? "",
          }
        : null,
    class:
      cls && cls._id
        ? {
            id: cls._id.toString(),
            name: cls.name ?? "",
            code: cls.code ?? "",
          }
        : null,
    teacher:
      teacher && teacher._id
        ? { id: teacher._id.toString(), fullName: teacher.fullName }
        : null,
    deadline: assignment.deadline ?? null,
    status: assignment.status,
    assignedAt: assignment.assignedAt,
  };
}

export async function updateAssignment(
  assignmentId: string,
  userId: string,
  role: string,
  data: UpdateAssignmentBody
): Promise<{ id: string; deadline: Date | null; status: AssignmentStatus }> {
  const assignment = await AssignmentModel.findById(assignmentId);

  if (!assignment) {
    throw new NotFoundError("Bài tập không tồn tại.");
  }

  if (role !== "admin" && assignment.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Không có quyền chỉnh sửa bài tập này.");
  }

  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};

  if (data.deadline === null) {
    unsetFields.deadline = 1;
  } else if (data.deadline !== undefined) {
    setFields.deadline = new Date(data.deadline);
  }

  if (data.status !== undefined) {
    setFields.status = data.status;
  }

  if (data.maxAttempts !== undefined) {
    setFields.maxAttempts = data.maxAttempts;
  }

  if (data.shuffleQuestions !== undefined) {
    setFields.shuffleQuestions = data.shuffleQuestions;
  }

  if (data.showScoreAfterSubmit !== undefined) {
    setFields.showScoreAfterSubmit = data.showScoreAfterSubmit;
  }

  const updateDoc: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) {
    updateDoc.$set = setFields;
  }
  if (Object.keys(unsetFields).length > 0) {
    updateDoc.$unset = unsetFields;
  }

  const updated =
    Object.keys(updateDoc).length > 0
      ? await AssignmentModel.findByIdAndUpdate(assignmentId, updateDoc, {
          returnDocument: "after",
          runValidators: true,
        })
      : assignment;

  if (!updated) {
    throw new NotFoundError("Bài tập không tồn tại.");
  }

  return {
    id: updated._id.toString(),
    deadline: updated.deadline ?? null,
    status: updated.status,
  };
}

export async function deleteAssignment(
  assignmentId: string,
  userId: string,
  role: string
): Promise<{ message: string }> {
  const assignment = await AssignmentModel.findById(assignmentId);

  if (!assignment) {
    throw new NotFoundError("Bài tập không tồn tại.");
  }

  if (role !== "admin" && assignment.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Không có quyền xóa bài tập này.");
  }

  const inProgress = await AttemptModel.countDocuments({
    assignmentId: assignment._id,
    status: "in_progress",
  });

  if (inProgress > 0) {
    throw new BadRequestError(
      "ASSIGNMENT_HAS_ACTIVE_ATTEMPTS",
      "Không thể xóa bài tập đang có học sinh làm bài."
    );
  }

  await AssignmentModel.deleteOne({ _id: assignment._id });

  return { message: "Đã xóa bài tập thành công" };
}

export async function getMyAssignments(
  studentId: string,
  filters: MyAssignmentsFilters = {}
): Promise<MyAssignment[]> {
  const classes = await ClassModel.find({ students: studentId }).select("_id");
  const classIds = classes.map((cls) => cls._id);

  // REQ-001: student chỉ được lọc theo lớp mình đang học.
  if (filters.classId && !classIds.some((id) => id.toString() === filters.classId)) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền truy cập bài tập của lớp này.");
  }

  const assignmentQuery: Record<string, unknown> = filters.classId
    ? { status: "active", classId: new mongoose.Types.ObjectId(filters.classId) }
    : {
        status: "active",
        $or: [{ classId: { $in: classIds } }, { studentId }],
      };

  const assignments = await AssignmentModel.find(assignmentQuery)
    .select("_id examId teacherId classId deadline showScoreAfterSubmit maxAttempts")
    .populate("examId", "title durationMinutes kind type curriculum sections.skill")
    .populate("teacherId", "fullName")
    .populate("classId", "name")
    .sort({ assignedAt: -1 })
    .lean();


  const entries: Array<{
    id: string;
    examId: string;
    examTitle: string;
    durationMinutes: number;
    deadline: Date | null;
    teacherName: string;
    classId: string | null;
    className: string | null;
    kind: ExamKind;
    type: ExamKind;
    curriculum?: IExamCurriculum;
    showScoreAfterSubmit?: boolean;
    maxAttempts?: number | null;
    skills?: string[];
  }> = [];

  for (const assignment of assignments) {
    const exam = assignment.examId as unknown as (PopulatedExam & {
      kind?: ExamKind;
      sections?: Array<{ skill: string }>;
    }) | null;

    if (!exam) continue;

    const examKind: ExamKind = exam.kind ?? (exam.type === "practice" ? "practice" : "mock");
    const examType: ExamKind = examKind;

    const requestedKind: ExamKind | undefined =
      filters.kind ??
      (filters.type === "exam" ? "mock" : filters.type);
    if (requestedKind && examKind !== requestedKind) {
      continue;
    }

    const teacher = assignment.teacherId as unknown as PopulatedTeacher | null;
    const cls = assignment.classId as unknown as PopulatedClass | null;

    entries.push({
      id: assignment._id.toString(),
      examId: exam._id.toString(),
      examTitle: exam.title,
      durationMinutes: exam.durationMinutes,
      deadline: assignment.deadline ?? null,
      teacherName: teacher?.fullName ?? "",
      classId: cls?._id ? cls._id.toString() : null,
      className: cls?.name ?? null,
      kind: examKind,
      type: examType,
      curriculum: exam.curriculum,
      showScoreAfterSubmit: assignment.showScoreAfterSubmit,
      maxAttempts: assignment.maxAttempts ?? null,
      skills: [...new Set(exam.sections?.map(({ skill }) => skill) ?? [])],
    });
  }

  const assignmentIds = entries.map((entry) => new mongoose.Types.ObjectId(entry.id));
  const examIds = entries.map((entry) => new mongoose.Types.ObjectId(entry.examId));

  const attempts: IAttempt[] =
    entries.length > 0
      ? ((await AttemptModel.find({
          studentId,
          $or: [
            { assignmentId: { $in: assignmentIds } },
            { examId: { $in: examIds }, assignmentId: null },
          ],
        })
          .select("assignmentId examId status scores submittedAt updatedAt")
          .lean()) as unknown as IAttempt[])
      : [];

  const result: MyAssignment[] = entries.map((entry) => {
    const directAttempts = attempts.filter(
      (attempt) => attempt.assignmentId?.toString() === entry.id
    );
    const candidates =
      directAttempts.length > 0
        ? directAttempts
        : attempts.filter(
            (attempt) =>
              !attempt.assignmentId && attempt.examId.toString() === entry.examId
          );
    const selected = selectAssignmentAttempt(candidates);
    const resolvedStatus: SubmissionStatus = selected ? selected.status : "not_started";
    const showScore = !isHiddenStudentAttempt("student", entry);
    const deadlinePassed = Boolean(
      entry.deadline && entry.deadline.getTime() < Date.now()
    );

    return {
      id: entry.id,
      examId: entry.examId,
      examTitle: entry.examTitle,
      durationMinutes: entry.durationMinutes,
      deadline: entry.deadline,
      submissionStatus:
        resolvedStatus === "not_started" && deadlinePassed ? "expired" : resolvedStatus,
      teacherName: entry.teacherName,
      classId: entry.classId,
      className: entry.className,
      attemptId: selected ? selected._id.toString() : null,
      ...(showScore ? {} : { showScore: false }),
      skills: entry.skills,
      maxAttempts: entry.maxAttempts,
      attemptsUsed: directAttempts.filter(
        ({ status }) => status === "submitted" || status === "expired"
      ).length,
      scores:
        showScore && selected && (selected.status === "submitted" || selected.status === "expired")
          ? entry.kind === "practice"
            ? {
                ...selected.scores,
                listeningBand: undefined,
                readingBand: undefined,
                overallBand: undefined,
              }
            : selected.scores
          : null,
      kind: entry.kind,
      examKind: entry.kind,
      type: entry.type,
      curriculum: entry.curriculum,
    };
  });

  // REQ-001: lọc theo trạng thái nộp nếu client yêu cầu.
  if (filters.status && filters.status !== "all") {
    return result.filter((item) => item.submissionStatus === filters.status);
  }

  return result;
}

/**
 * Assignments list for the teacher/admin dashboard.
 *
 * `classId` is populated with the roster so the UI can show real progress:
 * attempts are fetched once for the whole page (never the `answers` /
 * `resultDetails` arrays) and aggregated per assignment on the server.
 */
export async function getAssignmentsForTeacher(
  teacherId: string,
  role: string,
  filters: {
    classId?: string;
    examId?: string;
    status?: AssignmentStatus;
    kind?: ExamKind;
    type?: ExamKind | "exam";
    page: number;
    limit: number;
  }
): Promise<{
  assignments: TeacherAssignmentSummary[];
  meta: { page: number; limit: number; total: number; totalPages: number };
}> {
  const { classId, examId, status, kind, type, page, limit } = filters;
  const requestedKind: ExamKind | undefined =
    kind ?? (type === "exam" ? "mock" : type);
  const query: Record<string, unknown> = {};

  if (role !== "admin") {
    query.teacherId = teacherId;
  }

  if (classId) {
    query.classId = classId;
  }

  if (status) {
    query.status = status;
  }

  if (requestedKind) {
    const kindQuery = examKindFilter(requestedKind);
    if (examId) {
      const matchingExams = (await ExamModel.find({
        _id: examId,
        kind: kindQuery,
      } as mongoose.QueryFilter<IExam>)
        .select("_id")
        .lean()) as Array<{ _id: Types.ObjectId }>;
      if (matchingExams.length === 0) {
        return {
          assignments: [],
          meta: { page, limit, total: 0, totalPages: 1 },
        };
      }
      query.examId = matchingExams[0]._id;
    } else {
      const candidateExamIds = await AssignmentModel.distinct("examId", query);
      if (candidateExamIds.length === 0) {
        return {
          assignments: [],
          meta: { page, limit, total: 0, totalPages: 1 },
        };
      }
      const matchingExams = (await ExamModel.find({
        _id: { $in: candidateExamIds },
        kind: kindQuery,
      } as mongoose.QueryFilter<IExam>)
        .select("_id")
        .lean()) as Array<{ _id: Types.ObjectId }>;
      const matchingIds = matchingExams.map((e) => e._id);
      if (matchingIds.length === 0) {
        return {
          assignments: [],
          meta: { page, limit, total: 0, totalPages: 1 },
        };
      }
      query.examId = { $in: matchingIds };
    }
  } else if (examId) {
    query.examId = examId;
  }

  const skip = (page - 1) * limit;

  const [rawAssignments, total] = await Promise.all([
    AssignmentModel.find(query)
      .select(
        "_id examId classId studentId assignedAt deadline status maxAttempts shuffleQuestions showScoreAfterSubmit"
      )
      .populate("examId", "title durationMinutes kind type curriculum")
      .populate("classId", "name code students")
      .populate("studentId", "fullName email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    AssignmentModel.countDocuments(query),
  ]);
  const assignments = rawAssignments as unknown as PopulatedAssignment[];

  const attempts = assignments.length
    ? await AttemptModel.find({
        assignmentId: { $in: assignments.map((a) => a._id) },
      }).select("assignmentId studentId status")
    : [];

  // Aggregate per assignment, counting each student at most once.
  const progress = aggregateAttemptProgressByAssignment(attempts);
  const mappedAssignments = assignments.map((doc) =>
    formatTeacherAssignmentSummary(doc, progress.get(doc._id.toString()))
  );

  return {
    assignments: mappedAssignments,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function getAssignmentProgress(
  assignmentId: string,
  userId: string,
  role: string
): Promise<AssignmentProgressResult> {
  const assignment = await AssignmentModel.findById(assignmentId)
    .populate("examId", "title durationMinutes kind scoringMode sections.skill")
    .populate("classId", "name code students");

  if (!assignment) {
    throw new NotFoundError("Bài tập không tồn tại.");
  }

  if (role !== "admin" && assignment.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Không có quyền xem bài tập này.");
  }

  let studentList: Array<{ id: string; fullName: string; email: string }> = [];

  if (assignment.classId) {
    const classId =
      (assignment.classId as { _id?: Types.ObjectId })._id ?? assignment.classId;
    const cls = await ClassModel.findById(classId).populate<{
      students: Array<{ _id: Types.ObjectId; fullName: string; email: string }>;
    }>("students", "fullName email");

    if (cls && Array.isArray(cls.students)) {
      studentList = cls.students
        .filter((s) => Boolean(s && s._id))
        .map((s) => ({
          id: s._id.toString(),
          fullName: s.fullName,
          email: s.email,
        }));
    }
  } else if (assignment.studentId) {
    const student = await UserModel.findById(assignment.studentId).select("fullName email");
    if (student) {
      studentList = [
        {
          id: student._id.toString(),
          fullName: student.fullName,
          email: student.email,
        },
      ];
    }
  }

  const studentIds = studentList.map((s) => s.id);
  const attempts: IAttempt[] =
    studentIds.length > 0
      ? ((await AttemptModel.find({
          assignmentId: assignment._id,
          studentId: { $in: studentIds },
        })
          .select("_id studentId assignmentId status scores startedAt submittedAt updatedAt createdAt suspicious isLateSubmission totalPoints")
          .lean()) as unknown as IAttempt[])
      : [];

  const progress = formatAssignmentProgressResult(assignment, studentList, attempts);
  const hydratedAssignment = assignment as unknown as { examId?: { _id?: Types.ObjectId; kind?: ExamKind } | null };
  const hasWriting = progress.assignment.examSkills.includes("writing");
  const writingIds = hasWriting ? progress.students.flatMap((row) =>
    (row.status === "submitted" || row.status === "expired") && row.attemptId ? [row.attemptId] : []
  ) : [];
  const [analysis, gradedIds] = await Promise.all([
    hydratedAssignment.examId?._id && attempts.length
      ? getAssignmentExamAnalytics(hydratedAssignment.examId._id.toString(), assignment._id, studentIds) : null,
    writingIds.length ? WritingReviewModel.distinct("attemptId", { attemptId: { $in: writingIds } }) : [],
  ]);
  const graded = new Set(gradedIds.map(String));
  for (const row of progress.students) {
    if (row.attemptId && writingIds.includes(row.attemptId)) row.writingGraded = graded.has(row.attemptId);
  }
  return {
    ...progress,
    overview: { ...progress.overview, pendingWritingCount: writingIds.length - graded.size },
    bandDistribution: analysis?.bandDistribution ?? [],
    practiceDistribution: analysis?.practiceDistribution ?? [],
    topMissedQuestions: analysis?.hardestQuestions ?? [],
  };
}

export async function exportAssignmentCsv(
  assignmentId: string,
  userId: string,
  role: string
): Promise<string> {
  const progress = await getAssignmentProgress(assignmentId, userId, role);
  return formatAssignmentCsv(progress);
}
