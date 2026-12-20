import mongoose, { type Types } from "mongoose";
import type { SkillType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export type UserRole = "student" | "teacher" | "admin";

export type TeacherMode = "full" | "grader";

export interface ITeacherProfile {
  mode: TeacherMode;
  assignedClassIds: Types.ObjectId[];
  assignedStudentIds: Types.ObjectId[];
  canGradeWriting: boolean;
  canGradeSpeaking: boolean;
  canGradePaidRequests?: boolean;
  updatedBy?: Types.ObjectId;
  updatedAt?: Date;
}

export type UserStatus = "pending" | "active" | "inactive" | "suspended" | "rejected";

export type AccountTier = "free" | "premium";

export interface IConsumedRefreshHash {
  tokenHash: string;
  rotatedAt: Date;
}

export interface IRefreshSession {
  /**
   * ID của phiên, được nhúng vào access/refresh token. Với role bị giới hạn
   * một thiết bị, `User.activeSessionId` phải khớp với giá trị này.
   * Optional để tương thích các session cũ trước khi bật chính sách.
   */
  sessionId?: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  userAgent?: string;
  /**
   * I-1: hashes consumed by recent rotations of this session. Used to tell a
   * benign multi-tab refresh race (presented within a short grace window) apart
   * from a genuine replay of a long-rotated token.
   */
  consumedTokenHashes: IConsumedRefreshHash[];
}

export const MILESTONE_KEYS = [
  "entrance",
  "midterm_1",
  "final_1",
  "midterm_2",
  "final_course",
] as const;

export type MilestoneKey = (typeof MILESTONE_KEYS)[number];

export interface IMilestoneTestEntry {
  milestoneKey: MilestoneKey;
  label?: string;
  testDate?: Date | null;
  listening?: number | null;
  reading?: number | null;
  writing?: number | null;
  speaking?: number | null;
  notes?: string;
}

export interface IStudyPreferences {
  weeklyHours?: number;
  preferredDays?: number[];
  focusSkills?: SkillType[];
}

export interface IUser extends mongoose.Document {
  _id: Types.ObjectId;
  email: string;
  passwordHash: string;
  fullName: string;
  phone?: string;
  parentPhone?: string;
  classLevelLabel?: string;
  tuitionFee?: string;
  academicNotes?: string;
  milestoneTests?: IMilestoneTestEntry[];
  role: UserRole;
  teacherProfile?: ITeacherProfile;
  targetBand?: number;
  examDate?: Date;
  studyPreferences?: IStudyPreferences;
  lastLoginAt?: Date;
  lastActiveAt?: Date;
  avatarMediaId?: Types.ObjectId;
  status: UserStatus;
  accountTier: AccountTier;
  googleSub?: string;
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
  gradingCredits: number;
  creditedGradingOrderIds?: Types.ObjectId[];
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  rejectedReason?: string;
  pendingClassCode?: string;
  tokenVersion: number;
  /** FIX-04: server-side refresh sessions (hashed tokens) for rotation/revocation. */
  refreshSessions: IRefreshSession[];
  /**
   * Session đang hoạt động của các role bị giới hạn một thiết bị (mặc định
   * student). Access token có `sid` khác giá trị này sẽ bị từ chối ngay.
   */
  activeSessionId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ConsumedRefreshHashSchema = new Schema<IConsumedRefreshHash>(
  {
    tokenHash: { type: String, required: true },
    rotatedAt: { type: Date, required: true },
  },
  { _id: false }
);

const RefreshSessionSchema = new Schema<IRefreshSession>(
  {
    sessionId: { type: String },
    tokenHash: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    userAgent: { type: String },
    consumedTokenHashes: { type: [ConsumedRefreshHashSchema], default: [] },
  },
  { _id: false }
);

const milestoneTestSchema = new Schema<IMilestoneTestEntry>(
  {
    milestoneKey: {
      type: String,
      enum: MILESTONE_KEYS,
      required: true,
    },
    label: { type: String, trim: true, maxlength: 60 },
    testDate: { type: Date, default: null },
    listening: { type: Number, min: 0, max: 9.0, default: null },
    reading: { type: Number, min: 0, max: 9.0, default: null },
    writing: { type: Number, min: 0, max: 9.0, default: null },
    speaking: { type: Number, min: 0, max: 9.0, default: null },
    notes: { type: String, trim: true, maxlength: 500 },
  },
  { _id: false }
);

const TeacherProfileSchema = new Schema<ITeacherProfile>(
  {
    mode: {
      type: String,
      enum: ["full", "grader"],
      default: "full",
    },
    assignedClassIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Class" }],
      default: [],
    },
    assignedStudentIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    canGradeWriting: { type: Boolean, default: true },
    canGradeSpeaking: { type: Boolean, default: true },
    canGradePaidRequests: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    updatedAt: { type: Date },
  },
  { _id: false }
);

const StudyPreferencesSchema = new Schema<IStudyPreferences>(
  {
    weeklyHours: { type: Number, min: 1, max: 40 },
    preferredDays: { type: [{ type: Number, min: 0, max: 6 }], default: undefined },
    focusSkills: {
      type: [{ type: String, enum: ["listening", "reading", "writing", "speaking"] }],
      default: undefined,
    },
  },
  { _id: false }
);

const UserSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    parentPhone: { type: String, trim: true, maxlength: 30 },
    classLevelLabel: { type: String, trim: true, maxlength: 80 },
    tuitionFee: { type: String, trim: true, maxlength: 120 },
    academicNotes: { type: String, trim: true, maxlength: 2000 },
    milestoneTests: { type: [milestoneTestSchema], default: [] },
    role: { type: String, enum: ["student", "teacher", "admin"], default: "student" },
    teacherProfile: { type: TeacherProfileSchema, default: undefined },
    targetBand: { type: Number, min: 0, max: 9.0 },
    examDate: Date,
    studyPreferences: { type: StudyPreferencesSchema, default: undefined },
    lastLoginAt: Date,
    lastActiveAt: Date,
    avatarMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    status: {
      type: String,
      enum: ["pending", "active", "inactive", "suspended", "rejected"],
      default: "active",
    },
    accountTier: {
      type: String,
      enum: ["free", "premium"],
      default: "free",
    },
    googleSub: { type: String, trim: true },
    proExpiresAt: { type: Date, default: null },
    proTrialEndsAt: { type: Date, default: null },
    gradingCredits: { type: Number, default: 0, min: 0 },
    creditedGradingOrderIds: { type: [Schema.Types.ObjectId], default: undefined, select: false },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    approvedAt: { type: Date },
    rejectedReason: { type: String, trim: true, maxlength: 300 },
    pendingClassCode: { type: String, trim: true, uppercase: true, maxlength: 12 },
    tokenVersion: { type: Number, default: 0 },
    refreshSessions: { type: [RefreshSessionSchema], default: [] },
    activeSessionId: { type: String },
  },
  { timestamps: true, versionKey: false }
);

UserSchema.index({ email: 1 }, { unique: true });
UserSchema.index({ googleSub: 1 }, { unique: true, sparse: true });
UserSchema.index({ role: 1, status: 1 });
UserSchema.index({ role: 1, lastActiveAt: -1 });
UserSchema.index({ "teacherProfile.mode": 1, role: 1 });
UserSchema.index({ "teacherProfile.assignedClassIds": 1 });

export const UserModel = model<IUser>("User", UserSchema);
