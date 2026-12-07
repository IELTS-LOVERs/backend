import { requireUser } from "../../common/middlewares/auth.middleware.js";
import type { Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as antiCheatService from "./anti-cheat.service.js";
import type {
  LogExamEventBody,
  SuspiciousReportQuery,
  TriageAttemptBody,
} from "./anti-cheat.validation.js";


export async function logEvent(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as LogExamEventBody;
  const result = await antiCheatService.logEvent(body, user.id);
  sendSuccess(res, result);
}

export async function getEvents(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const result = await antiCheatService.getAttemptEvents(attemptId, user);
  sendSuccess(res, result);
}

export async function getSuspiciousReport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as SuspiciousReportQuery;
  const result = await antiCheatService.getTriageAttempts(
    user.id,
    user.role,
    req.path === "/suspicious" && query.riskTier === undefined && query.reviewStatus === undefined
      ? { ...query, riskTier: "actionable" }
      : query,
    user.teacherMode
  );
  sendSuccess(res, result.items, 200, result.pagination);
}

export async function reviewAttempt(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await antiCheatService.reviewAttempt(
    req.params.attemptId as string, user.id, req.body as TriageAttemptBody
  );
  sendSuccess(res, result);
}

