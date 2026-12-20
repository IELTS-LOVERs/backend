import { assertOwnership } from "../../common/utils/ownership.util.js";
import {
  invalidateGraderScopeCache,
  resolveGraderScope,
} from "../../common/utils/grader-scope.util.js";
import { randomInt } from "node:crypto";
import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { computeExamDeadlineMeta } from "../users/student-tracking.util.js";
import {
  UserModel,
  type IMilestoneTestEntry,
  type TeacherMode,
} from "../users/user.model.js";
import { serializeMilestoneTests } from "../users/user.serializer.js";
import { ClassModel, type IClass } from "./class.model.js";
import type { BatchAddStudentsBody, CreateClassBody, UpdateClassBody } from "./class.validation.js";

// Excludes visually confusing characters: 0, O, 1, I, L.
const CLASS_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CLASS_CODE_LENGTH = 6;
const CLASS_CODE_MAX_ATTEMPTS = 10;

export interface ClassSummary {
  id: string;
  name: string;
  code: string;
  description: string | null;
  studentsCount: number;
  assignmentsCount?: number;
  targetBand?: number;
  level?: string;
  schedule?: IClass["schedule"];
  startDate?: Date;
  endDate?: Date;
  status?: IClass["status"];
  lastActivityAt?: Date;
}

export interface StudentSummary {
  id: string;
  email?: string;
  fullName: string;
  targetBand: number | null;
  phone?: string | null;
  parentPhone?: string | null;
  classLevelLabel?: string | null;
  tuitionFee?: string | null;
  academicNotes?: string | null;
  examDate?: Date | null;
  daysToExam?: number | null;
  isExamWithinTwoMonths?: boolean;
  milestoneTests?: ReturnType<typeof serializeMilestoneTests>;
}

// REQ-003: thông tin bổ sung cho học sinh khi liệt kê lớp của mình.
export interface StudentClassSummary extends ClassSummary {
  teacher: { id: string; fullName: string } | null;
  assignmentsTotal: number;
  assignmentsSubmitted: number;
}

export interface ClassDetail extends ClassSummary {
  teacher: { id: string; fullName: string };
  students: StudentSummary[];
}

interface PopulatedStudent {
  _id: Types.ObjectId;
  email: string;
  fullName: string;
  targetBand?: number;
  phone?: string;
  parentPhone?: string;
  classLevelLabel?: string;
  tuitionFee?: string;
  academicNotes?: string;
  examDate?: Date;
  milestoneTests?: IMilestoneTestEntry[];
}

interface PopulatedTeacher {
  _id: Types.ObjectId;
  fullName: string;
}

export function createRandomClassCode(): string {
  let code = "";
  for (let i = 0; i < CLASS_CODE_LENGTH; i += 1) {
    code += CLASS_CODE_ALPHABET[randomInt(0, CLASS_CODE_ALPHABET.length)];
  }
  return code;
}

export async function generateClassCode(): Promise<string> {
  for (let attempt = 0; attempt < CLASS_CODE_MAX_ATTEMPTS; attempt += 1) {
    const code = createRandomClassCode();
    const exists = await ClassModel.exists({ code });
    if (!exists) return code;
  }

  throw new ConflictError("CONFLICT", "Không thể tạo mã lớp duy nhất, vui lòng thử lại.");
}

function serializeSummary(cls: IClass): ClassSummary {
  return {
    id: cls._id.toString(),
    name: cls.name,
    code: cls.code,
    description: cls.description ?? null,
    studentsCount: cls.students.length,
    ...(cls.targetBand === undefined ? {} : { targetBand: cls.targetBand }),
    ...(cls.level === undefined ? {} : { level: cls.level }),
    ...(cls.schedule === undefined ? {} : { schedule: cls.schedule }),
    ...(cls.startDate === undefined ? {} : { startDate: cls.startDate }),
    ...(cls.endDate === undefined ? {} : { endDate: cls.endDate }),
    ...(cls.status === undefined ? {} : { status: cls.status }),
    ...(cls.lastActivityAt === undefined ? {} : { lastActivityAt: cls.lastActivityAt }),
  };
}

export function isMember(cls: Pick<IClass, "students">, studentId: string): boolean {
  return cls.students.some((id) => id.toString() === studentId);
}


function normalizeScheduleInput(
  schedule: NonNullable<CreateClassBody["schedule"]>
) {
  const sessions = schedule.sessions?.length
    ? [...schedule.sessions].sort((a, b) => a.dayOfWeek - b.dayOfWeek)
    : undefined;
  const daysOfWeek =
    schedule.daysOfWeek ??
    (sessions
      ? Array.from(new Set(sessions.map((s) => s.dayOfWeek))).sort((a, b) => a - b)
      : undefined);
  const startTime = schedule.startTime ?? sessions?.find((s) => s.startTime)?.startTime;
  const endTime = schedule.endTime ?? sessions?.find((s) => s.endTime)?.endTime;

  return {
    ...(daysOfWeek ? { daysOfWeek } : {}),
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
    ...(sessions ? { sessions } : {}),
    timezone: schedule.timezone ?? "Asia/Ho_Chi_Minh",
    ...(schedule.nextSessionAt
      ? { nextSessionAt: new Date(schedule.nextSessionAt) }
      : {}),
  };
}

export async function createClass(
  teacherId: string,
  data: CreateClassBody
): Promise<ClassSummary & { teacherId: string }> {
  const code = await generateClassCode();

  const cls = await ClassModel.create({
    name: data.name,
    code,
    description: data.description,
    ...(data.targetBand != null ? { targetBand: data.targetBand } : {}),
    ...(data.level != null ? { level: data.level } : {}),
    ...(data.schedule != null ? { schedule: normalizeScheduleInput(data.schedule) } : {}),
    ...(data.startDate ? { startDate: new Date(data.startDate) } : {}),
    ...(data.endDate ? { endDate: new Date(data.endDate) } : {}),
    ...(data.status ? { status: data.status } : {}),
    teacherId: new mongoose.Types.ObjectId(teacherId),
    students: [],
  });

  return {
    ...serializeSummary(cls),
    assignmentsCount: 0,
    teacherId: cls.teacherId.toString(),
  };
}

export async function getClassesByUser(
  userId: string,
  role: string,
  teacherMode?: TeacherMode
): Promise<ClassSummary[] | StudentClassSummary[]> {
  let filter: Record<string, unknown>;
  if (role === "admin") {
    filter = {};
  } else if (role === "teacher") {
    if (teacherMode === "grader") {
      const scope = await resolveGraderScope(userId);
      filter =
        scope.mode === "grader"
          ? { _id: { $in: scope.classIds } }
          : { teacherId: userId };
    } else {
      filter = { teacherId: userId };
    }
  } else {
    filter = { students: userId };
  }

  const classes = await ClassModel.find(filter).sort({ createdAt: -1 });

  if (role !== "student") {
    if (classes.length === 0) return [];
    const classIds = classes.map((cls) => cls._id);
    const counts = await AssignmentModel.aggregate<{
      _id: Types.ObjectId;
      count: number;
    }>([
      { $match: { classId: { $in: classIds }, status: "active" } },
      { $group: { _id: "$classId", count: { $sum: 1 } } },
    ]);
    const countByClass = new Map(counts.map((row) => [row._id.toString(), row.count]));
    return classes.map((cls) => ({
      ...serializeSummary(cls),
      assignmentsCount: countByClass.get(cls._id.toString()) ?? 0,
    }));
  }

  return enrichStudentClasses(classes, userId);
}

// REQ-003: học sinh cần thấy giáo viên phụ trách và tiến độ bài tập của từng lớp.
async function enrichStudentClasses(
  classes: IClass[],
  studentId: string
): Promise<StudentClassSummary[]> {
  const classIds = classes.map((cls) => cls._id);
  const teacherIds = classes.map((cls) => cls.teacherId);

  const teachers = await UserModel.find({ _id: { $in: teacherIds } }).select("fullName");
  const teacherNameById = new Map(teachers.map((t) => [t._id.toString(), t.fullName]));

  const assignments = await AssignmentModel.find({
    classId: { $in: classIds },
    status: "active",
  }).select("_id classId");

  const totalByClass = new Map<string, number>();
  const classByAssignment = new Map<string, string>();
  for (const assignment of assignments) {
    const classId = assignment.classId?.toString();
    if (!classId) continue;
    totalByClass.set(classId, (totalByClass.get(classId) ?? 0) + 1);
    classByAssignment.set(assignment._id.toString(), classId);
  }

  const submittedByClass = new Map<string, Set<string>>();
  if (assignments.length > 0) {
    const attempts = await AttemptModel.find({
      studentId,
      assignmentId: { $in: assignments.map((assignment) => assignment._id) },
      status: { $in: ["submitted", "expired"] },
    }).select("assignmentId");

    for (const attempt of attempts) {
      const assignmentId = attempt.assignmentId?.toString();
      if (!assignmentId) continue;
      const classId = classByAssignment.get(assignmentId);
      if (!classId) continue;
      const set = submittedByClass.get(classId) ?? new Set<string>();
      set.add(assignmentId);
      submittedByClass.set(classId, set);
    }
  }

  return classes.map((cls) => {
    const id = cls._id.toString();
    const teacherName = teacherNameById.get(cls.teacherId.toString());

    return {
      ...serializeSummary(cls),
      assignmentsCount: totalByClass.get(id) ?? 0,
      teacher: teacherName
        ? { id: cls.teacherId.toString(), fullName: teacherName }
        : null,
      assignmentsTotal: totalByClass.get(id) ?? 0,
      assignmentsSubmitted: submittedByClass.get(id)?.size ?? 0,
    };
  });
}

export async function getClassDetail(
  classId: string,
  userId: string,
  role: string,
  teacherMode?: TeacherMode
): Promise<ClassDetail> {
  let graderScope: Awaited<ReturnType<typeof resolveGraderScope>> | null = null;
  if (role === "teacher" && teacherMode === "grader") {
    const scope = await resolveGraderScope(userId);
    if (scope.mode === "grader") {
      graderScope = scope;
    }
  }
  const isGrader = graderScope !== null;
  const isStudent = role === "student";
  const rosterFields = isStudent
    ? "fullName targetBand"
    : isGrader
      ? "email fullName classLevelLabel milestoneTests targetBand examDate"
      : "email fullName phone parentPhone classLevelLabel tuitionFee academicNotes milestoneTests targetBand examDate";

  const cls = await ClassModel.findById(classId)
    .populate("students", rosterFields)
    .populate("teacherId", "fullName");

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  if (role !== "admin") {
    if (graderScope) {
      const inScope = graderScope.classIds.some(
        (id) => id.toString() === cls._id.toString()
      );
      if (!inScope) {
        throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền truy cập thông tin lớp này.");
      }
    } else {
      const teacher = cls.teacherId as unknown as PopulatedTeacher | null;
      const teacherIdStr =
        teacher && (teacher as unknown as { _id: Types.ObjectId })._id
          ? (teacher as unknown as { _id: Types.ObjectId })._id.toString()
          : cls.teacherId?.toString();

      const isTeacher = teacherIdStr === userId;
      const isEnrolled = (cls.students ?? []).some((s: unknown) => {
        const studentObj = s as { _id?: Types.ObjectId } | Types.ObjectId | null;
        const sId =
          studentObj && typeof (studentObj as { _id?: Types.ObjectId })._id !== "undefined"
            ? (studentObj as { _id: Types.ObjectId })._id.toString()
            : studentObj?.toString();
        return sId === userId;
      });

      if (!isTeacher && !isEnrolled) {
        throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền truy cập thông tin lớp này.");
      }
    }
  }

  const students = ((cls.students ?? []) as unknown as (PopulatedStudent | null)[])
    .filter((student): student is PopulatedStudent => Boolean(student && student._id))
    .map((student) => {
      const id = student._id.toString();
      if (isStudent) {
        return {
          id,
          fullName: student.fullName,
          targetBand: id === userId ? (student.targetBand ?? null) : null,
        };
      }
      const examMeta = computeExamDeadlineMeta(student.examDate);
      return {
        id,
        email: student.email,
        fullName: student.fullName,
        targetBand: student.targetBand ?? null,
        ...(isGrader
          ? {}
          : {
              phone: student.phone ?? null,
              parentPhone: student.parentPhone ?? null,
              tuitionFee: student.tuitionFee ?? null,
              academicNotes: student.academicNotes ?? null,
            }),
        classLevelLabel: student.classLevelLabel ?? null,
        examDate: student.examDate ?? null,
        daysToExam: examMeta.daysToExam,
        isExamWithinTwoMonths: examMeta.isExamWithinTwoMonths,
        milestoneTests: serializeMilestoneTests(student.milestoneTests),
      };
    });

  const teacher = cls.teacherId as unknown as PopulatedTeacher | null;

  return {
    ...serializeSummary(cls),
    teacher:
      teacher && teacher._id
        ? { id: teacher._id.toString(), fullName: teacher.fullName }
        : { id: "", fullName: "" },
    students,
  };
}

export async function updateClass(
  classId: string,
  userId: string,
  role: string,
  data: UpdateClassBody
): Promise<ClassSummary> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  assertOwnership(cls, userId, role);

  if (data.name !== undefined) {
    cls.name = data.name;
  }

  if (data.description !== undefined) {
    cls.description = data.description;
  }
  if (data.targetBand !== undefined) cls.targetBand = data.targetBand ?? undefined;
  if (data.level !== undefined) cls.level = data.level ?? undefined;
  if (data.schedule !== undefined) {
    cls.schedule = data.schedule ? normalizeScheduleInput(data.schedule) : undefined;
  }
  if (data.startDate !== undefined) cls.startDate = data.startDate ? new Date(data.startDate) : undefined;
  if (data.endDate !== undefined) cls.endDate = data.endDate ? new Date(data.endDate) : undefined;
  if (data.status !== undefined) cls.status = data.status;

  await cls.save();
  invalidateGraderScopeCache();

  return serializeSummary(cls);
}

export async function deleteClass(
  classId: string,
  userId: string,
  role: string
): Promise<{ message: string }> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  assertOwnership(cls, userId, role);

  const activeAssignments = await AssignmentModel.countDocuments({
    classId: cls._id,
    status: "active",
  });

  if (activeAssignments > 0) {
    throw new BadRequestError(
      "CLASS_HAS_ACTIVE_ASSIGNMENTS",
      "Không thể xóa lớp đang có bài tập được giao. Hãy hủy hoặc lưu trữ các bài tập trước."
    );
  }

  await ClassModel.deleteOne({ _id: cls._id });
  invalidateGraderScopeCache();

  return { message: "Đã xóa lớp học thành công" };
}

export async function joinClass(
  studentId: string,
  code: string
): Promise<{ classId: string; name: string; message: string }> {
  const cls = await ClassModel.findOne({ code: code.toUpperCase().trim() });

  if (!cls) {
    throw new BadRequestError("CLASS_CODE_INVALID", "Mã lớp không tồn tại hoặc không hợp lệ.");
  }

  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const result = await ClassModel.updateOne(
    { _id: cls._id, students: { $ne: studentObjId } },
    { $addToSet: { students: studentObjId } }
  );

  if (result.matchedCount === 0) {
    throw new BadRequestError("STUDENT_ALREADY_IN_CLASS", "Học sinh đã là thành viên của lớp này.");
  }

  invalidateGraderScopeCache();

  return { classId: cls._id.toString(), name: cls.name, message: "Tham gia lớp học thành công" };
}

export async function addStudentByEmail(
  classId: string,
  userId: string,
  role: string,
  email: string
): Promise<{ message: string; student: { id: string; email: string; fullName: string } }> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  assertOwnership(cls, userId, role);

  const student = await UserModel.findOne({ email: email.toLowerCase().trim(), role: "student" });

  if (!student) {
    throw new NotFoundError("Không tìm thấy học sinh với email này.");
  }

  const result = await ClassModel.updateOne(
    { _id: cls._id, students: { $ne: student._id } },
    { $addToSet: { students: student._id } }
  );

  if (result.matchedCount === 0) {
    throw new BadRequestError("STUDENT_ALREADY_IN_CLASS", "Học sinh đã là thành viên của lớp này.");
  }

  invalidateGraderScopeCache();

  return {
    message: "Đã thêm học sinh vào lớp",
    student: { id: student._id.toString(), email: student.email, fullName: student.fullName },
  };
}

export interface BatchAddStudentsResult {
  message: string;
  addedCount: number;
  alreadyEnrolledCount: number;
  notFoundEmails: string[];
  addedStudents: Array<{ id: string; email: string; fullName: string }>;
}

/**
 * Adds multiple students into a class by student IDs and/or emails.
 */
export async function batchAddStudents(
  classId: string,
  userId: string,
  role: string,
  data: BatchAddStudentsBody
): Promise<BatchAddStudentsResult> {
  const cls = await ClassModel.findById(classId);
  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  assertOwnership(cls, userId, role);

  const normalizedEmails = [
    ...new Set((data.emails ?? []).map((e) => e.toLowerCase().trim()).filter(Boolean)),
  ];
  const validIds = [
    ...new Set((data.studentIds ?? []).filter((id) => mongoose.isValidObjectId(id))),
  ].map((id) => new mongoose.Types.ObjectId(id));

  const orConditions: Array<Record<string, unknown>> = [];
  if (validIds.length > 0) {
    orConditions.push({ _id: { $in: validIds } });
  }
  if (normalizedEmails.length > 0) {
    orConditions.push({ email: { $in: normalizedEmails } });
  }

  if (orConditions.length === 0) {
    throw new BadRequestError("VALIDATION_ERROR", "Cần chọn ít nhất một học sinh.");
  }

  const matchedStudents = (await UserModel.find({
    role: "student",
    $or: orConditions,
  })
    .select("_id email fullName")
    .lean()) as Array<{ _id: Types.ObjectId; email: string; fullName: string }>;

  const matchedEmailSet = new Set(matchedStudents.map((s) => s.email.toLowerCase()));
  const notFoundEmails = normalizedEmails.filter((e) => !matchedEmailSet.has(e));

  const enrolledSet = new Set((cls.students ?? []).map((id) => id.toString()));
  const toAdd = matchedStudents.filter((s) => !enrolledSet.has(s._id.toString()));
  const alreadyEnrolledCount = matchedStudents.length - toAdd.length;

  if (toAdd.length > 0) {
    await ClassModel.updateOne(
      { _id: cls._id },
      { $addToSet: { students: { $each: toAdd.map((s) => s._id) } } }
    );
    invalidateGraderScopeCache();
  }

  return {
    message:
      toAdd.length > 0
        ? `Đã thêm ${toAdd.length} học sinh vào lớp`
        : "Tất cả học sinh được chọn đã có trong lớp hoặc không tìm thấy",
    addedCount: toAdd.length,
    alreadyEnrolledCount,
    notFoundEmails,
    addedStudents: toAdd.map((s) => ({
      id: s._id.toString(),
      email: s.email,
      fullName: s.fullName,
    })),
  };
}

export async function removeStudent(
  classId: string,
  userId: string,
  role: string,
  studentId: string
): Promise<{ message: string }> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  assertOwnership(cls, userId, role);

  if (!mongoose.isValidObjectId(studentId)) {
    throw new BadRequestError("STUDENT_NOT_IN_CLASS", "Học sinh không thuộc lớp học này.");
  }

  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const result = await ClassModel.updateOne(
    { _id: cls._id, students: studentObjId },
    { $pull: { students: studentObjId } }
  );

  if (result.matchedCount === 0) {
    throw new BadRequestError("STUDENT_NOT_IN_CLASS", "Học sinh không thuộc lớp học này.");
  }

  invalidateGraderScopeCache();

  return { message: "Đã xóa học sinh khỏi lớp học" };
}

// REQ-002: học sinh tự rời lớp.
export async function leaveClass(
  classId: string,
  studentId: string
): Promise<{ message: string }> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  if (!mongoose.isValidObjectId(studentId)) {
    throw new BadRequestError("STUDENT_NOT_IN_CLASS", "Bạn không thuộc lớp học này.");
  }

  const studentObjId = new mongoose.Types.ObjectId(studentId);
  const result = await ClassModel.updateOne(
    { _id: cls._id, students: studentObjId },
    { $pull: { students: studentObjId } }
  );

  if (result.matchedCount === 0) {
    throw new BadRequestError("STUDENT_NOT_IN_CLASS", "Bạn không thuộc lớp học này.");
  }

  invalidateGraderScopeCache();

  return { message: "Đã rời lớp học thành công" };
}

export { assertOwnership };
