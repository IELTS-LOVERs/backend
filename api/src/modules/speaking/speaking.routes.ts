import { Router } from "express";
import { z } from "zod";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { authenticate, requireUser } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import { roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import { presignGetObject } from "../../config/minio.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel } from "../users/user.model.js";
import { touchUserLastActive } from "../users/user-activity.js";
import { SpeakingEvaluationModel, type SpeakingEvaluation } from "./speaking-evaluation.model.js";

const router = Router();
const id = z.string().regex(/^[0-9a-fA-F]{24}$/, "Mã không hợp lệ");
const band = z.number().min(0).max(9).multipleOf(0.5);
const fields = {
  evaluatedAt: z.iso.datetime().optional(),
  sessionLabel: z.string().trim().max(120).optional(),
  topic: z.string().trim().max(200).optional(),
  criteria: z.object({ fc: band, lr: band, gra: band, p: band }).optional(),
  overallBand: band.optional(),
  notes: z.string().trim().max(2000).optional(),
  nextFocus: z.string().trim().max(500).optional(),
  audioMediaId: id.optional(),
};
const evaluation = z.object({ ...fields, studentId: id, classId: id.optional() })
  .refine((value) => value.criteria || value.overallBand !== undefined, {
    message: "Nhập Band Speaking hoặc điểm theo bốn tiêu chí.",
  });
const listQuery = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  classId: id.optional(),
  studentId: id.optional(),
});
const patch = z.object(fields);
type Actor = { id: string; role: string };

export function serializeSpeakingEvaluation(row: Omit<SpeakingEvaluation, "studentId" | "classId" | "teacherId" | "audioMediaId"> & {
  studentId: SpeakingEvaluation["studentId"] | string;
  classId?: SpeakingEvaluation["classId"] | string;
  teacherId: SpeakingEvaluation["teacherId"] | string;
  audioMediaId?: SpeakingEvaluation["audioMediaId"] | string;
}) {
  return {
    id: row._id.toString(),
    studentId: row.studentId.toString(),
    classId: row.classId?.toString() ?? null,
    teacherId: row.teacherId.toString(),
    evaluatedAt: row.evaluatedAt,
    sessionLabel: row.sessionLabel,
    topic: row.topic,
    criteria: row.criteria,
    overallBand: row.overallBand,
    notes: row.notes,
    nextFocus: row.nextFocus,
    audioMediaId: row.audioMediaId?.toString(),
  };
}

async function loadClass(actor: Actor, classId: string) {
  const cls = await ClassModel.findById(classId).select("teacherId students").lean();
  if (!cls) throw new NotFoundError("Lớp học không tồn tại.");
  if (actor.role !== "admin" && cls.teacherId.toString() !== actor.id) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách lớp này.");
  }
  return cls;
}

async function assertAudio(actor: Actor, ids: string[]) {
  if (!ids.length) return;
  const eligible = await MediaModel.countDocuments({
    _id: { $in: ids }, type: "audio", status: "confirmed",
    ...(actor.role === "admin" ? {} : { uploadedBy: actor.id }),
  });
  if (eligible !== ids.length) throw new BadRequestError("VALIDATION_ERROR", "Tệp thu âm không hợp lệ.");
}

function values(data: z.infer<typeof patch>) {
  const { criteria, overallBand, evaluatedAt, ...rest } = data;
  const computed = criteria
    ? roundIeltsBand((criteria.fc + criteria.lr + criteria.gra + criteria.p) / 4)
    : overallBand;
  return {
    ...rest,
    ...(criteria ? { criteria } : {}),
    ...(computed !== undefined ? { overallBand: computed } : {}),
    ...(evaluatedAt ? { evaluatedAt: new Date(evaluatedAt) } : {}),
  };
}

async function list(actor: Actor, query: z.infer<typeof listQuery>) {
  const { classId, studentId, page, limit } = query;
  if (actor.role !== "student" && classId) await loadClass(actor, classId);
  if (actor.role === "teacher" && !classId && studentId && !(await canStaffViewStudent(actor, studentId))) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách học viên này.");
  }
  const filter = actor.role === "student" ? { studentId: actor.id } : {
    ...(classId ? { classId } : {}),
    ...(studentId ? { studentId } : {}),
    ...(actor.role === "teacher" && !classId && !studentId ? { teacherId: actor.id } : {}),
  };
  const [rows, total, latest] = await Promise.all([
    SpeakingEvaluationModel.find(filter).sort({ evaluatedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    SpeakingEvaluationModel.countDocuments(filter),
    actor.role === "student" ? SpeakingEvaluationModel.find(filter).select("overallBand")
      .sort({ evaluatedAt: -1, _id: -1 }).limit(3).lean() : [],
  ]);
  const mediaIds = rows.flatMap((row) => row.audioMediaId ? [row.audioMediaId] : []);
  const audios = mediaIds.length ? await MediaModel.find({
    _id: { $in: mediaIds }, type: "audio", status: "confirmed",
  }).select("key").lean() : [];
  const byId = new Map(audios.map((audio) => [audio._id.toString(), audio.key]));
  const items = await Promise.all(rows.map(async (row) => {
    const key = row.audioMediaId && byId.get(row.audioMediaId.toString());
    return { ...serializeSpeakingEvaluation(row), audioUrl: key ? await presignGetObject(key, 900) : null };
  }));
  return {
    items,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    ...(actor.role === "student" ? {
      rollingSpeakingBand: latest.length ? roundIeltsBand(latest.reduce((sum, row) => sum + row.overallBand, 0) / latest.length) : null,
    } : {}),
  };
}

router.get("/me", authenticate, requireRoles("student"), validate(z.object({ query: listQuery })), async (req, res) => {
  sendSuccess(res, await list(requireUser(req), req.query as unknown as z.infer<typeof listQuery>));
});

router.get("/", authenticate, requireRoles("teacher", "admin"), validate(z.object({ query: listQuery })), async (req, res) => {
  sendSuccess(res, await list(requireUser(req), req.query as unknown as z.infer<typeof listQuery>));
});

router.post("/", authenticate, requireRoles("teacher", "admin"), validate(z.object({ body: evaluation })), async (req, res) => {
  const actor = requireUser(req);
  const data = req.body as z.infer<typeof evaluation>;
  const cls = data.classId ? await loadClass(actor, data.classId) : null;
  const eligible = cls ? cls.students.some((studentId) => studentId.toString() === data.studentId)
    : await canStaffViewStudent(actor, data.studentId);
  if (!eligible) throw new ForbiddenError("FORBIDDEN", "Học viên không thuộc phạm vi của bạn.");
  if (!(await UserModel.exists({ _id: data.studentId, role: "student" }))) throw new NotFoundError("Học viên không tồn tại.");
  await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : []);
  const row = await SpeakingEvaluationModel.create({
    evaluatedAt: new Date(), ...values(data), studentId: data.studentId, classId: data.classId, teacherId: actor.id,
  });
  void touchUserLastActive(actor.id);
  sendSuccess(res, serializeSpeakingEvaluation(row), 201);
});

const batch = z.object({
  classId: id,
  evaluatedAt: fields.evaluatedAt,
  sessionLabel: fields.sessionLabel,
  items: z.array(evaluation).min(1).max(100),
});
router.post("/batch", authenticate, requireRoles("teacher", "admin"), validate(z.object({ body: batch })), async (req, res) => {
  const actor = requireUser(req);
  const data = req.body as z.infer<typeof batch>;
  const cls = await loadClass(actor, data.classId);
  const roster = new Set(cls.students.map(String));
  const studentIds = new Set(data.items.map((item) => item.studentId));
  if (studentIds.size !== data.items.length) throw new BadRequestError("VALIDATION_ERROR", "Mỗi học viên chỉ được nhập một lần.");
  if ([...studentIds].some((studentId) => !roster.has(studentId))) {
    throw new ForbiddenError("FORBIDDEN", "Có học viên không thuộc lớp này.");
  }
  await assertAudio(actor, [...new Set(data.items.flatMap((item) => item.audioMediaId ? [item.audioMediaId] : []))]);
  const evaluatedAt = data.evaluatedAt ? new Date(data.evaluatedAt) : new Date();
  const rows = await SpeakingEvaluationModel.insertMany(data.items.map((item) => {
    const record = values(item);
    return {
      ...record, evaluatedAt, sessionLabel: data.sessionLabel ?? item.sessionLabel,
      overallBand: record.overallBand!,
      studentId: item.studentId, classId: data.classId, teacherId: actor.id,
    };
  }));
  void touchUserLastActive(actor.id);
  sendSuccess(res, { items: rows.map(serializeSpeakingEvaluation) }, 201);
});

const params = z.object({ id });
router.patch("/:id", authenticate, requireRoles("teacher", "admin"), validate(z.object({ params, body: patch })), async (req, res) => {
  const actor = requireUser(req);
  const data = req.body as z.infer<typeof patch>;
  await assertAudio(actor, data.audioMediaId ? [data.audioMediaId] : []);
  const row = await SpeakingEvaluationModel.findOneAndUpdate({
    _id: req.params.id, ...(actor.role === "admin" ? {} : { teacherId: actor.id }),
  }, { $set: values(data) }, { returnDocument: "after", runValidators: true });
  if (!row) throw new NotFoundError("Đánh giá Speaking không tồn tại.");
  void touchUserLastActive(actor.id);
  sendSuccess(res, serializeSpeakingEvaluation(row));
});

router.delete("/:id", authenticate, requireRoles("teacher", "admin"), validate(z.object({ params })), async (req, res) => {
  const actor = requireUser(req);
  const row = await SpeakingEvaluationModel.findOneAndDelete({
    _id: req.params.id, ...(actor.role === "admin" ? {} : { teacherId: actor.id }),
  });
  if (!row) throw new NotFoundError("Đánh giá Speaking không tồn tại.");
  sendSuccess(res, { message: "Đã xóa đánh giá Speaking." });
});

export { router as speakingRoutes };
