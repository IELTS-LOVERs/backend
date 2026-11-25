import mongoose, { type Types } from "mongoose";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { csvEscape } from "../../common/utils/csv.js";
import { AttemptModel, type IAttempt, type IAttemptScores } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import {
  ExamModel,
  type ExamKind,
  type IExamCurriculum,
  type IExam,
} from "../exams/exam.model.js";
import { collectExamSkills, examKindFilter } from "../exams/exam.mapper.js";
import type { SkillType } from "../questions/question.model.js";
import { UserModel } from "../users/user.model.js";
import {
  AssignmentModel,
  type AssignmentStatus,
  type IAssignment,
} from "./assignment.model.js";
import type { CreateAssignmentBody, UpdateAssignmentBody } from "./assignment.validation.js";

export type SubmissionStatus = "not_started" | "in_progress" | "submitted" | "expired";

const SUBMISSION_STATUS_PRIORITY: Record<SubmissionStatus, number> = {
  not_started: 0,
  expired: 1,
  in_progress: 2,
  submitted: 3,
};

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

export interface MyAssignment {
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

  if (exam.kind === "practice") {
    throw new BadRequestError(
      "PRACTICE_NOT_ASSIGNABLE",
      "Bài luyện tập được làm tự do, không thể giao như bài tập/đề thi."
    );
  }

  if (data.classId) {
    const cls = await ClassModel.findById(data.classId);

    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }

    if (role !== "admin" && cls.teacherId.toString() !== teacherId) {
      throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
    }
  }

  if (data.studentId) {
    const student = await UserModel.findById(data.studentId);

    if (!student || student.role !== "student") {
      throw new NotFoundError("Học sinh không tồn tại.");
    }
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

  let assignQuery = AssignmentModel.find(assignmentQuery);
  if (typeof (assignQuery as { select?: unknown }).select === "function") {
    assignQuery = (assignQuery as { select: (p: string) => typeof assignQuery }).select(
      "_id examId teacherId classId deadline"
    );
  }
  let chainedAssign = assignQuery
    .populate("examId", "title durationMinutes kind type curriculum")
    .populate("teacherId", "fullName")
    .populate("classId", "name")
    .sort({ assignedAt: -1 });
  if (typeof (chainedAssign as { lean?: unknown }).lean === "function") {
    chainedAssign = (chainedAssign as { lean: () => typeof chainedAssign }).lean();
  }
  const assignments = await chainedAssign;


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
  }> = [];

  for (const assignment of assignments) {
    const exam = assignment.examId as unknown as (PopulatedExam & { kind?: ExamKind }) | null;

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
    });
  }

  const assignmentIds = entries.map((entry) => new mongoose.Types.ObjectId(entry.id));
  const examIds = entries.map((entry) => new mongoose.Types.ObjectId(entry.examId));

  const attemptsQuery =
    entries.length > 0
      ? AttemptModel.find({
          studentId,
          $or: [
            { assignmentId: { $in: assignmentIds } },
            { examId: { $in: examIds }, assignmentId: null },
          ],
        })
      : [];

  let rawAttempts: unknown;
  if (Array.isArray(attemptsQuery)) {
    rawAttempts = attemptsQuery;
  } else if (typeof (attemptsQuery as { select?: unknown }).select === "function") {
    let sel = (attemptsQuery as { select: (p: string) => unknown }).select(
      "assignmentId examId status scores submittedAt updatedAt"
    );
    if (typeof (sel as { lean?: unknown }).lean === "function") {
      sel = (sel as { lean: () => unknown }).lean();
    }
    rawAttempts = await sel;
  } else {
    rawAttempts = await attemptsQuery;
  }
  const attempts = (Array.isArray(rawAttempts) ? rawAttempts : []) as unknown as IAttempt[];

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
      scores:
        selected && (selected.status === "submitted" || selected.status === "expired")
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

export interface TeacherAssignmentOverview {
  totalStudents: number;
  submittedCount: number;
  inProgressCount: number;
  notStartedCount: number;
  averageBand: number | null;
}

export interface AssignmentProgressStudent {
  student: {
    id: string;
    fullName: string;
    email: string;
  };
  attemptId: string | null;
  status: "not_started" | "in_progress" | "submitted" | "expired";
  scores?: IAttemptScores;
  submittedAt?: Date;
  suspicious?: boolean;
}

export interface AssignmentProgressResult {
  assignment: {
    id: string;
    examId: string;
    examTitle: string;
    examSkills: SkillType[];
    deadline: Date | null;
    maxAttempts: number;
    status: AssignmentStatus;
    class: {
      id: string;
      name: string;
      code: string;
    } | null;
  };
  overview: TeacherAssignmentOverview;
  students: AssignmentProgressStudent[];
}

export interface TeacherAssignmentSummary {
  id: string;
  examId: string;
  examTitle: string;
  kind: ExamKind;
  type: ExamKind;
  curriculum?: IExamCurriculum;
  classId: string | null;
  className: string | null;
  targetLabel: string;
  studentId: string | null;
  assignedAt?: Date;
  deadline: Date | null;
  status: AssignmentStatus;
  maxAttempts: number;
  shuffleQuestions: boolean;
  showScoreAfterSubmit: boolean;
  stats: { assigned: number; submitted: number; inProgress: number };
}

interface PopulatedExamRef {
  _id: Types.ObjectId;
  title?: string;
  kind?: ExamKind;
  type?: string;
  curriculum?: IExamCurriculum;
}

interface PopulatedClassRef {
  _id: Types.ObjectId;
  name?: string;
  students?: Types.ObjectId[];
}

interface PopulatedStudentRef {
  _id?: Types.ObjectId;
  fullName?: string;
  email?: string;
}

type PopulatedAssignment = Omit<IAssignment, "examId" | "classId" | "studentId"> & {
  examId?: PopulatedExamRef | null;
  classId?: PopulatedClassRef | null;
  studentId?: PopulatedStudentRef | Types.ObjectId | string | null;
};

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
      let examFind = ExamModel.find({
        _id: examId,
        kind: kindQuery,
      } as mongoose.QueryFilter<IExam>);
      if (typeof (examFind as { select?: unknown }).select === "function") {
        examFind = (examFind as { select: (p: string) => typeof examFind }).select("_id");
      }
      if (typeof (examFind as { lean?: unknown }).lean === "function") {
        examFind = (examFind as { lean: () => typeof examFind }).lean();
      }
      const matchingExams = (await examFind) as unknown as Array<{ _id: Types.ObjectId }>;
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
      let examFind = ExamModel.find({
        _id: { $in: candidateExamIds },
        kind: kindQuery,
      } as mongoose.QueryFilter<IExam>);
      if (typeof (examFind as { select?: unknown }).select === "function") {
        examFind = (examFind as { select: (p: string) => typeof examFind }).select("_id");
      }
      if (typeof (examFind as { lean?: unknown }).lean === "function") {
        examFind = (examFind as { lean: () => typeof examFind }).lean();
      }
      const matchingExams = (await examFind) as unknown as Array<{ _id: Types.ObjectId }>;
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
  const progress = new Map<
    string,
    { submitted: Set<string>; inProgress: Set<string> }
  >();
  for (const attempt of attempts) {
    if (!attempt.assignmentId || !attempt.studentId) continue;

    const key = attempt.assignmentId.toString();
    const entry = progress.get(key) ?? {
      submitted: new Set<string>(),
      inProgress: new Set<string>(),
    };
    const studentKey = attempt.studentId.toString();
    if (attempt.status === "submitted" || attempt.status === "expired") {
      entry.submitted.add(studentKey);
    } else if (attempt.status === "in_progress") {
      entry.inProgress.add(studentKey);
    }
    progress.set(key, entry);
  }

  const mappedAssignments = assignments.map((doc): TeacherAssignmentSummary => {
    const exam = doc.examId ?? null;
    const cls = doc.classId ?? null;
    const studentObj = doc.studentId ?? null;
    const studentRef =
      studentObj && typeof studentObj === "object" && "fullName" in studentObj
        ? (studentObj as PopulatedStudentRef)
        : null;
    const studentIdStr = studentRef?._id
      ? studentRef._id.toString()
      : studentObj
        ? String(studentObj)
        : null;
    const studentLabel = studentRef
      ? studentRef.fullName?.trim() || studentRef.email || "—"
      : "—";

    const itemKind: ExamKind =
      exam?.kind ?? (exam?.type === "practice" ? "practice" : "mock");
    const entry = progress.get(doc._id.toString());
    const assigned = cls?.students?.length ?? (studentIdStr ? 1 : 0);

    return {
      id: doc._id.toString(),
      examId: exam?._id?.toString() ?? "",
      examTitle: exam?.title ?? "",
      kind: itemKind,
      type: itemKind,
      curriculum: exam?.curriculum,
      classId: cls?._id?.toString() ?? null,
      className: cls?.name ?? null,
      targetLabel: cls?.name ?? studentLabel,
      studentId: studentIdStr,
      assignedAt: doc.assignedAt,
      deadline: doc.deadline ?? null,
      status: doc.status,
      maxAttempts: doc.maxAttempts,
      shuffleQuestions: doc.shuffleQuestions,
      showScoreAfterSubmit: doc.showScoreAfterSubmit,
      stats: {
        assigned,
        submitted: entry?.submitted.size ?? 0,
        inProgress: entry
          ? [...entry.inProgress].filter((id) => !entry.submitted.has(id)).length
          : 0,
      },
    };
  });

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
    .populate("examId", "title durationMinutes sections.skill")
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
  const targetExamId =
    (assignment.examId as { _id?: Types.ObjectId } | null)?._id ?? assignment.examId;

  const attemptsQuery =
    studentIds.length > 0
      ? AttemptModel.find({
          assignmentId: assignment._id,
          studentId: { $in: studentIds },
        })
      : [];

  let attempts: IAttempt[];
  if (Array.isArray(attemptsQuery)) {
    attempts = attemptsQuery;
  } else if (typeof (attemptsQuery as { select?: unknown }).select === "function") {
    let sel = (attemptsQuery as { select: (p: string) => unknown }).select(
      "_id studentId assignmentId status scores submittedAt updatedAt createdAt suspicious"
    );
    if (typeof (sel as { lean?: unknown }).lean === "function") {
      sel = (sel as { lean: () => unknown }).lean();
    }
    attempts = (await sel) as unknown as IAttempt[];
  } else {
    attempts = (await attemptsQuery) as unknown as IAttempt[];
  }

  const STATUS_PRIORITY: Record<string, number> = {
    not_started: 0,
    expired: 1,
    in_progress: 2,
    submitted: 3,
  };

  const students: AssignmentProgressStudent[] = studentList.map((student) => {
    const studentAttempts = attempts.filter(
      (a) => a.studentId.toString() === student.id
    );

    if (studentAttempts.length === 0) {
      const deadlinePassed = Boolean(
        assignment.deadline && assignment.deadline.getTime() < Date.now()
      );
      return {
        student,
        attemptId: null,
        status: deadlinePassed ? "expired" : "not_started",
      };
    }

    studentAttempts.sort((a, b) => {
      const isCurrentAssignA =
        a.assignmentId?.toString() === assignment._id.toString() ? 1 : 0;
      const isCurrentAssignB =
        b.assignmentId?.toString() === assignment._id.toString() ? 1 : 0;
      if (isCurrentAssignA !== isCurrentAssignB) {
        return isCurrentAssignB - isCurrentAssignA;
      }

      const prioA = STATUS_PRIORITY[a.status] ?? 0;
      const prioB = STATUS_PRIORITY[b.status] ?? 0;
      if (prioA !== prioB) {
        return prioB - prioA;
      }

      const timeRefA = a.submittedAt ?? a.updatedAt ?? a.createdAt;
      const timeRefB = b.submittedAt ?? b.updatedAt ?? b.createdAt;
      const timeA = timeRefA ? new Date(timeRefA).getTime() : 0;
      const timeB = timeRefB ? new Date(timeRefB).getTime() : 0;
      return timeB - timeA;
    });

    const bestAttempt = studentAttempts[0];
    const item: AssignmentProgressStudent = {
      student,
      attemptId: bestAttempt._id ? bestAttempt._id.toString() : null,
      status: bestAttempt.status,
    };

    if (bestAttempt.scores) {
      item.scores = bestAttempt.scores;
    }
    if (bestAttempt.submittedAt) {
      item.submittedAt = bestAttempt.submittedAt;
    }
    if (typeof bestAttempt.suspicious === "boolean") {
      item.suspicious = bestAttempt.suspicious;
    }

    return item;
  });

  const totalStudents = studentList.length;
  let submittedCount = 0;
  let inProgressCount = 0;
  let notStartedCount = 0;

  for (const item of students) {
    if (
      item.status === "submitted" ||
      (item.status === "expired" && item.attemptId !== null)
    ) {
      submittedCount += 1;
    } else if (item.status === "in_progress") {
      inProgressCount += 1;
    } else if (item.status === "not_started") {
      notStartedCount += 1;
    }
  }

  const submittedBands = students
    .filter(
      (item) =>
        (item.status === "submitted" || item.status === "expired") &&
        typeof item.scores?.overallBand === "number" &&
        !Number.isNaN(item.scores.overallBand)
    )
    .map((item) => item.scores!.overallBand!);

  const averageBand =
    submittedBands.length > 0
      ? Math.round(
          (submittedBands.reduce((acc, val) => acc + val, 0) / submittedBands.length) * 10
        ) / 10
      : null;

  const overview: TeacherAssignmentOverview = {
    totalStudents,
    submittedCount,
    inProgressCount,
    notStartedCount,
    averageBand,
  };

  const examObj = assignment.examId as {
    _id?: Types.ObjectId;
    title?: string;
    sections?: Array<{ skill?: string | null }>;
  } | null;
  const classObj = assignment.classId as {
    _id?: Types.ObjectId;
    name?: string;
    code?: string;
  } | null;

  return {
    assignment: {
      id: assignment._id.toString(),
      examId: targetExamId ? targetExamId.toString() : "",
      examTitle: examObj?.title ?? "",
      examSkills: collectExamSkills(examObj?.sections),
      deadline: assignment.deadline ?? null,
      maxAttempts: assignment.maxAttempts ?? 1,
      status: assignment.status ?? "active",
      class:
        classObj && classObj.name
          ? {
              id: (classObj._id ?? classObj).toString(),
              name: classObj.name,
              code: classObj.code ?? "",
            }
          : null,
    },
    overview,
    students,
  };
}

export async function exportAssignmentCsv(
  assignmentId: string,
  userId: string,
  role: string
): Promise<string> {
  const progress = await getAssignmentProgress(assignmentId, userId, role);

  const header = [
    "Student",
    "Email",
    "Status",
    "Listening",
    "Reading",
    "Writing",
    "Overall",
    "SubmittedAt",
    "Suspicious",
  ];

  const lines = [header.join(",")];

  for (const item of progress.students) {
    const scores = item.scores;

    lines.push(
      [
        csvEscape(item.student.fullName),
        csvEscape(item.student.email),
        csvEscape(item.status),
        csvEscape(scores?.listeningBand ?? ""),
        csvEscape(scores?.readingBand ?? ""),
        csvEscape(scores?.writingBand ?? ""),
        csvEscape(scores?.overallBand ?? ""),
        csvEscape(item.submittedAt ? item.submittedAt.toISOString() : ""),
        csvEscape(item.suspicious === true ? "yes" : "no"),
      ].join(",")
    );
  }

  return lines.join("\n");
}
