import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import { env } from "./config/env.js";
import { sendSuccess } from "./common/utils/response.util.js";
import { errorHandler } from "./common/middlewares/errorHandler.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { adminUserRoutes, userRoutes } from "./modules/users/user.routes.js";
import { adminBillingRoutes, billingRoutes } from "./modules/billing/billing.routes.js";
import { gradingRequestRoutes } from "./modules/billing/grading-request.routes.js";
import { classRoutes } from "./modules/classes/class.routes.js";
import { questionRoutes } from "./modules/questions/question.routes.js";
import { examRoutes } from "./modules/exams/exam.routes.js";
import { assignmentRoutes } from "./modules/assignments/assignment.routes.js";
import { attemptRoutes } from "./modules/attempts/attempt.routes.js";
import {
  gradingAttemptRoutes,
  gradingRoutes,
  writingReviewRoutes,
} from "./modules/grading/grading.routes.js";
import { mediaRoutes } from "./modules/media/media.routes.js";
import { antiCheatRoutes } from "./modules/anti-cheat/anti-cheat.routes.js";
import { dashboardRoutes } from "./modules/dashboard/dashboard.routes.js";
import { analyticsRoutes } from "./modules/analytics/analytics.routes.js";
import { practiceRoutes } from "./modules/practice/practice.routes.js";
import {
  lessonAttemptRoutes,
  lessonPracticeRoutes,
} from "./modules/lesson/lesson.routes.js";
import { collectionRoutes } from "./modules/collections/collection.routes.js";
import { speakingRoutes } from "./modules/speaking/speaking.routes.js";
import {
  adminAiRoutes,
  aiJobRoutes,
  aiQuotaRoutes,
} from "./modules/ai-gateway/index.js";
import { dictionaryRoutes } from "./modules/dictionary/dictionary.routes.js";
import { vocabularyRoutes } from "./modules/vocabulary/vocabulary.routes.js";
import { writingRevisionRoutes } from "./modules/writing-revisions/writing-revision.routes.js";
import { aiFeedbackRoutes } from "./modules/ai-feedback/ai-writing-feedback.routes.js";
import { aiSpeakingFeedbackRoutes } from "./modules/ai-feedback/ai-speaking-feedback.routes.js";
import { examImportRoutes } from "./modules/exam-import/exam-import.routes.js";
import {
  placementRoutes,
  teacherPlacementRoutes,
} from "./modules/placement/placement.routes.js";
import {
  studentStudyPlanRoutes,
  studyPlanRoutes,
} from "./modules/study-plan/study-plan.routes.js";
import { discussionRoutes } from "./modules/discussions/discussion.routes.js";
import { courseRoutes } from "./modules/courses/course.routes.js";
import { registerCourseBillingHandlers } from "./modules/courses/course.service.js";
import { teacherCourseRoutes } from "./modules/courses/teacher-course.routes.js";
import { notificationRoutes } from "./modules/notifications/notification.routes.js";
import { minioClient } from "./config/minio.js";

registerCourseBillingHandlers();

const app = express();

// I-3: behind Cloudflare Tunnel / reverse proxies, the client IP arrives in
// X-Forwarded-For. The number of trusted hops is configurable (set
// TRUST_PROXY_HOPS=0 when the API is reachable directly) so `req.ip` stays
// accurate in logs — and would stay accurate if rate limiting is re-enabled.
app.set("trust proxy", env.TRUST_PROXY_HOPS);

app.use(helmet());
app.use(
  cors({
    origin: env.CORS_ORIGIN,
    credentials: true,
  })
);
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as express.Request).rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

async function probeDependency(probe: () => Promise<unknown>) {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const available = await Promise.race([
      probe(),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 2000); }),
    ]);
    return { status: available ? "ok" : "down", latencyMs: Math.round(performance.now() - start) };
  } catch {
    return { status: "down", latencyMs: Math.round(performance.now() - start) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

app.get("/api/health", async (_req, res) => {
  const [database, storage] = await Promise.all([
    probeDependency(async () => mongoose.connection.db?.admin().ping()),
    probeDependency(() => minioClient.bucketExists(env.MINIO_BUCKET)),
  ]);
  sendSuccess(res, {
    status: database.status === "ok" && storage.status === "ok" ? "ok" : "degraded",
    timestamp: new Date(),
    services: {
      api: { status: "ok", uptimeSeconds: Math.floor(process.uptime()) },
      database,
      storage: { ...storage, bucket: env.MINIO_BUCKET },
    },
  });
});

// Rate limiting policy:
// Global `/api`, `/api/auth/register`, and `/api/auth/refresh` rate limiting are
// disabled at the application layer (delegated to WAF/reverse proxy), while
// `POST /api/auth/login` keeps `authLimiter` mounted in `auth.routes.ts`
// (20 failed attempts/min/IP with `skipSuccessfulRequests: true`).

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/admin/users", adminUserRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/admin/billing", adminBillingRoutes);
app.use("/api/grading-requests", gradingRequestRoutes);
app.use("/api/classes", classRoutes);
app.use("/api/questions", questionRoutes);
app.use("/api/exams", examRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/attempts", attemptRoutes);
app.use("/api/attempts", lessonAttemptRoutes);
app.use("/api/attempts", gradingAttemptRoutes);
app.use("/api/grading", gradingRoutes);
app.use("/api/writing-reviews", writingReviewRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/anti-cheat", antiCheatRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/practice", practiceRoutes);
app.use("/api/practice", lessonPracticeRoutes);
app.use("/api/collections", collectionRoutes);
app.use("/api/speaking-evaluations", speakingRoutes);
app.use("/api/ai-jobs", aiJobRoutes);
app.use("/api/ai", aiQuotaRoutes);
app.use("/api/admin/ai", adminAiRoutes);
app.use("/api/dictionary", dictionaryRoutes);
app.use("/api/vocabulary", vocabularyRoutes);
app.use("/api/writing-revisions", writingRevisionRoutes);
app.use("/api/ai-feedback", aiFeedbackRoutes);
app.use("/api/ai-feedback", aiSpeakingFeedbackRoutes);
app.use("/api/exam-imports", examImportRoutes);
app.use("/api/placement", placementRoutes);
app.use("/api/teacher/placement", teacherPlacementRoutes);
app.use("/api/study-plans", studyPlanRoutes);
app.use("/api/students", studentStudyPlanRoutes);
app.use("/api/discussions", discussionRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/teacher/courses", teacherCourseRoutes);
app.use("/api/notifications", notificationRoutes);


app.use((_req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: "NOT_FOUND",
      message: "Endpoint không tồn tại.",
      details: null,
    },
  });
});

app.use(errorHandler);

export { app };
export default app;
