import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface ClassScheduleSession {
  dayOfWeek: number;
  startTime?: string;
  endTime?: string;
}

export interface ClassSchedule {
  daysOfWeek?: number[];
  startTime?: string;
  endTime?: string;
  sessions?: ClassScheduleSession[];
  timezone?: string;
  nextSessionAt?: Date;
}

export interface IClass extends mongoose.Document {
  _id: Types.ObjectId;
  name: string;
  code: string;
  description?: string;
  targetBand?: number;
  level?: string;
  schedule?: ClassSchedule;
  startDate?: Date;
  endDate?: Date;
  status?: "active" | "archived";
  lastActivityAt?: Date;
  teacherId: Types.ObjectId;
  students: Types.ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

const ClassScheduleSessionSchema = new Schema<ClassScheduleSession>({
  dayOfWeek: { type: Number, required: true, min: 0, max: 6 },
  startTime: String,
  endTime: String,
}, { _id: false });

const ClassScheduleSchema = new Schema<ClassSchedule>({
  daysOfWeek: { type: [{ type: Number, min: 0, max: 6 }], default: undefined },
  startTime: String,
  endTime: String,
  sessions: { type: [ClassScheduleSessionSchema], default: undefined },
  timezone: { type: String, default: "Asia/Ho_Chi_Minh" },
  nextSessionAt: Date,
}, { _id: false });

const ClassSchema = new Schema<IClass>(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, uppercase: true, trim: true },
    description: { type: String, trim: true },
    targetBand: { type: Number, min: 0, max: 9, validate: (value: number) => Number.isInteger(value * 2) },
    level: { type: String, trim: true, maxlength: 60 },
    schedule: ClassScheduleSchema,
    startDate: Date,
    endDate: Date,
    status: { type: String, enum: ["active", "archived"], default: "active" },
    lastActivityAt: Date,
    teacherId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    students: [{ type: Schema.Types.ObjectId, ref: "User" }],
  },
  { timestamps: true, versionKey: false }
);

ClassSchema.index({ code: 1 }, { unique: true });
ClassSchema.index({ teacherId: 1 });
ClassSchema.index({ students: 1 });
ClassSchema.index({ teacherId: 1, status: 1, lastActivityAt: -1 });

export const ClassModel = model<IClass>("Class", ClassSchema);
