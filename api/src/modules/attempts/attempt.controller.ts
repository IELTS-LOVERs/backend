import { requireUser } from "../../common/middlewares/auth.middleware.js";
import type { Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as attemptLifecycleService from "./attempt-lifecycle.service.js";
import * as attemptService from "./attempt.service.js";
import type {
  AutosaveAnswersBody,
  GetMyAttemptsQuery,
  ListSubmissionsQuery,
  StartAttemptBody,
  UpsertWritingOutlineBody,
} from "./attempt.validation.js";


export async function start(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { examId, assignmentId, practiceMode, timerMode, customDurationMinutes } =
    req.body as StartAttemptBody;
  const result = await attemptService.startAttempt(
    user.id,
    examId,
    assignmentId,
    practiceMode,
    {
      role: user.role,
      accountTier: user.accountTier,
      ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
      ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
    },
    { timerMode, customDurationMinutes }
  );
  sendSuccess(res, result, 201);
}

export async function getAttempt(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.getAttemptForRecovery(id, user.id, {
    role: user.role,
    accountTier: user.accountTier,
    ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
    ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
  });
  sendSuccess(res, result);
}

export async function getRevision(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.getAttemptRevision(id, user.id);
  sendSuccess(res, result);
}

export async function getExamContent(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.getAttemptExam(id, user.id, {
    role: user.role,
    accountTier: user.accountTier,
    ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
    ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
  });
  sendSuccess(res, result);
}

export async function upsertWritingOutline(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const body = req.body as UpsertWritingOutlineBody;
  const result = await attemptLifecycleService.upsertWritingOutline(id, user.id, body);
  sendSuccess(res, result);
}

export async function autosave(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const { answers, writingTelemetry } = req.body as AutosaveAnswersBody;
  const result = await attemptLifecycleService.autosaveAnswers(
    id,
    user.id,
    answers,
    writingTelemetry
  );
  sendSuccess(res, result);
}

export async function submit(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.submitAttempt(id, user.id);
  sendSuccess(res, result);
}

export async function getResult(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.getAttemptResult(id, {
    id: user.id,
    role: user.role,
    accountTier: user.accountTier,
    ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
    ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}

export async function getReview(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await attemptService.getAttemptReview(id, {
    id: user.id,
    role: user.role,
    accountTier: user.accountTier,
    ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
    ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}

export async function listSubmissions(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = (req.query ?? {}) as unknown as ListSubmissionsQuery;
  const result = await attemptService.listSubmissions(
    { id: user.id, role: user.role, teacherMode: user.teacherMode },
    query
  );
  sendSuccess(res, result);
}

export async function getMyAttempts(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = (req.query ?? {}) as unknown as GetMyAttemptsQuery;
  const result = await attemptService.getMyAttempts(user.id, query);
  sendSuccess(res, result);
}

