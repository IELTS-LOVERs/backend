import mongoose from "mongoose";
import { ForbiddenError } from "../errors/AppError.js";
import { AssignmentModel } from "../../modules/assignments/assignment.model.js";
import { ClassModel } from "../../modules/classes/class.model.js";
import type { TeacherMode } from "../../modules/users/user.model.js";
import { resolveGraderScope } from "./grader-scope.util.js";

/**
 * Shared authorization rule for teacher/admin access to a student's progress.
 *
 * - Admin: can inspect any valid student id.
 * - Teacher: must own a class containing the student, or have created an
 *   assignment targeted directly at that student.
 * - Student: only their own id (callers still enforce this separately).
 */
export async function canStaffViewStudent(
  viewer: { id: string; role: string; teacherMode?: TeacherMode },
  studentId: string
): Promise<boolean> {
  if (viewer.role === "admin") {
    return mongoose.isValidObjectId(studentId);
  }

  if (viewer.role !== "teacher") {
    return viewer.id === studentId;
  }

  if (
    !mongoose.isValidObjectId(viewer.id) ||
    !mongoose.isValidObjectId(studentId)
  ) {
    return false;
  }

  if (viewer.teacherMode === "grader") {
    const scope = await resolveGraderScope(viewer.id);
    if (scope.mode === "grader") {
      return scope.studentIds.some((id) => id.toString() === studentId);
    }
  }

  const [classExists, assignmentExists] = await Promise.all([
    ClassModel.exists({
      teacherId: new mongoose.Types.ObjectId(viewer.id),
      students: new mongoose.Types.ObjectId(studentId),
    }),
    AssignmentModel.exists({
      teacherId: new mongoose.Types.ObjectId(viewer.id),
      studentId: new mongoose.Types.ObjectId(studentId),
    }),
  ]);

  return Boolean(classExists || assignmentExists);
}

export interface TeacherStudentScope {
  ownedClassIds: mongoose.Types.ObjectId[];
  ownedClassCodes: string[];
  myStudentIds: mongoose.Types.ObjectId[];
  allEnrolledStudentIds: mongoose.Types.ObjectId[];
  foreignAssignedStudentIds: mongoose.Types.ObjectId[];
  foreignClassCodes: string[];
}

export async function getTeacherStudentScope(
  teacherId: string,
  teacherMode?: TeacherMode
): Promise<TeacherStudentScope> {
  if (!mongoose.isValidObjectId(teacherId)) {
    return {
      ownedClassIds: [],
      ownedClassCodes: [],
      myStudentIds: [],
      allEnrolledStudentIds: [],
      foreignAssignedStudentIds: [],
      foreignClassCodes: [],
    };
  }

  if (teacherMode === "grader") {
    const scope = await resolveGraderScope(teacherId);
    if (scope.mode === "grader") {
      return {
        ownedClassIds: scope.classIds,
        ownedClassCodes: [],
        myStudentIds: scope.studentIds,
        allEnrolledStudentIds: [],
        foreignAssignedStudentIds: [],
        foreignClassCodes: [],
      };
    }
  }

  const teacherObjId = new mongoose.Types.ObjectId(teacherId);
  const [
    ownedClasses,
    myAssignedStudentIds,
    allEnrolledStudentIds,
    foreignAssignedStudentIds,
    foreignClassCodes,
  ] = await Promise.all([
    ClassModel.find({ teacherId: teacherObjId }).select("_id code students").lean(),
    AssignmentModel.distinct("studentId", {
      teacherId: teacherObjId,
      studentId: { $ne: null },
    }),
    ClassModel.distinct("students"),
    AssignmentModel.distinct("studentId", {
      teacherId: { $ne: teacherObjId },
      studentId: { $ne: null },
    }),
    ClassModel.distinct("code", { teacherId: { $ne: teacherObjId } }),
  ]);

  const myStudentMap = new Map<string, mongoose.Types.ObjectId>();
  const ownedClassIds: mongoose.Types.ObjectId[] = [];
  const ownedClassCodes: string[] = [];

  for (const cls of ownedClasses) {
    ownedClassIds.push(cls._id as mongoose.Types.ObjectId);
    if (cls.code) ownedClassCodes.push(cls.code);
    for (const sid of cls.students ?? []) {
      const idStr = sid.toString();
      if (!myStudentMap.has(idStr)) {
        myStudentMap.set(idStr, new mongoose.Types.ObjectId(idStr));
      }
    }
  }

  for (const sid of myAssignedStudentIds) {
    if (!sid) continue;
    const idStr = String(sid);
    if (mongoose.isValidObjectId(idStr) && !myStudentMap.has(idStr)) {
      myStudentMap.set(idStr, new mongoose.Types.ObjectId(idStr));
    }
  }

  return {
    ownedClassIds,
    ownedClassCodes,
    myStudentIds: Array.from(myStudentMap.values()),
    allEnrolledStudentIds: allEnrolledStudentIds as mongoose.Types.ObjectId[],
    foreignAssignedStudentIds: foreignAssignedStudentIds as mongoose.Types.ObjectId[],
    foreignClassCodes: foreignClassCodes as string[],
  };
}

export async function assertTeacherCanManageStudent(
  actor: { id: string; role: string },
  targetUser: {
    _id: mongoose.Types.ObjectId | string;
    role: string;
    pendingClassCode?: string;
  },
  options: {
    allowUnassigned?: boolean;
    forbidSharedClass?: boolean;
    pendingClass?: { teacherId?: mongoose.Types.ObjectId | string | null } | null;
  } = {}
): Promise<void> {
  if (actor.role !== "teacher") return;

  if (targetUser.role !== "student") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Giáo viên chỉ có quyền quản lý tài khoản học viên."
    );
  }

  const targetId = targetUser._id.toString();
  if (!mongoose.isValidObjectId(actor.id) || !mongoose.isValidObjectId(targetId)) {
    throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
  }

  if (targetUser.pendingClassCode) {
    const pendingClass =
      options.pendingClass !== undefined
        ? options.pendingClass
        : await ClassModel.findOne({ code: targetUser.pendingClassCode });

    if (
      pendingClass &&
      pendingClass.teacherId &&
      pendingClass.teacherId.toString() !== actor.id
    ) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học viên đăng ký vào lớp của giáo viên khác."
      );
    }
  }

  const canView = await canStaffViewStudent(actor, targetId);
  if (!canView) {
    if (!options.allowUnassigned) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền quản lý học viên thuộc lớp hoặc bài tập của mình."
      );
    }

    const targetObjId = new mongoose.Types.ObjectId(targetId);
    const [anyClass, anyAssignment] = await Promise.all([
      ClassModel.exists({ students: targetObjId }),
      AssignmentModel.exists({ studentId: targetObjId }),
    ]);

    if (anyClass || anyAssignment) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học viên đang thuộc lớp hoặc bài tập của giáo viên khác."
      );
    }
  }

  if (options.forbidSharedClass) {
    const targetObjId = new mongoose.Types.ObjectId(targetId);
    const actorObjId = new mongoose.Types.ObjectId(actor.id);
    const [inOtherClass, hasOtherAssignment] = await Promise.all([
      ClassModel.exists({
        students: targetObjId,
        teacherId: { $ne: actorObjId },
      }),
      AssignmentModel.exists({
        studentId: targetObjId,
        teacherId: { $ne: actorObjId },
      }),
    ]);
    if (inOtherClass || hasOtherAssignment) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Không thể xoá học viên đang học lớp hoặc có bài tập của giáo viên khác."
      );
    }
  }
}
