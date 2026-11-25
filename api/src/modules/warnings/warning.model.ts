import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface IStudentWarning extends mongoose.Document {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  issuedBy: Types.ObjectId;
  classId?: Types.ObjectId;
  assignmentId?: Types.ObjectId;
  reason: string;
  acknowledgedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const StudentWarningSchema = new Schema<IStudentWarning>(
  {
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    issuedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    classId: { type: Schema.Types.ObjectId, ref: "Class" },
    assignmentId: { type: Schema.Types.ObjectId, ref: "Assignment" },
    reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 500 },
    acknowledgedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

StudentWarningSchema.index({ studentId: 1, createdAt: -1 });
StudentWarningSchema.index({ issuedBy: 1, createdAt: -1 });

export const StudentWarningModel = model<IStudentWarning>(
  "StudentWarning",
  StudentWarningSchema
);
