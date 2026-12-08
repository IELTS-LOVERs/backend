import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type CourseEnrollmentStatus = "active" | "expired" | "revoked";
export type CourseEnrollmentSource = "admin" | "vietqr" | "pro";

export interface ICourseEnrollment extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  courseId: Types.ObjectId;
  status: CourseEnrollmentStatus;
  source: CourseEnrollmentSource;
  orderId?: Types.ObjectId;
  grantedBy?: Types.ObjectId;
  enrolledAt: Date;
  expiresAt?: Date | null;
  completedLessonsCount: number;
  progressPct: number;
  lastLessonId?: Types.ObjectId;
  lastAccessedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CourseEnrollmentSchema = new Schema<ICourseEnrollment>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    courseId: { type: Schema.Types.ObjectId, ref: "Course", required: true },
    status: {
      type: String,
      enum: ["active", "expired", "revoked"],
      default: "active",
      required: true,
    },
    source: {
      type: String,
      enum: ["admin", "vietqr", "pro"],
      required: true,
    },
    orderId: { type: Schema.Types.ObjectId, ref: "PaymentOrder" },
    grantedBy: { type: Schema.Types.ObjectId, ref: "User" },
    enrolledAt: { type: Date, default: Date.now, required: true },
    expiresAt: { type: Date, default: null },
    completedLessonsCount: { type: Number, default: 0, min: 0 },
    progressPct: { type: Number, default: 0, min: 0, max: 100 },
    lastLessonId: { type: Schema.Types.ObjectId, ref: "CourseLesson" },
    lastAccessedAt: { type: Date },
  },
  { timestamps: true, versionKey: false }
);

CourseEnrollmentSchema.index({ userId: 1, courseId: 1 }, { unique: true });
CourseEnrollmentSchema.index({ courseId: 1, status: 1, enrolledAt: -1 });
CourseEnrollmentSchema.index({ userId: 1, status: 1 });

export const CourseEnrollmentModel = model<ICourseEnrollment>(
  "CourseEnrollment",
  CourseEnrollmentSchema
);
