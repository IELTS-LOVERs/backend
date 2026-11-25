import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as warningService from "./warning.service.js";
import type { IssueWarningBody } from "./warning.validation.js";

export async function issueWarning(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const studentId = req.params.id as string;
  const body = req.body as IssueWarningBody;
  const warning = await warningService.issueStudentWarning(studentId, body, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, warning, 201);
}

export async function listStudentWarnings(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const studentId = req.params.id as string;
  const warnings = await warningService.listStudentWarnings(studentId, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, warnings);
}

export async function deleteWarning(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const studentId = req.params.id as string;
  const warningId = req.params.warningId as string;
  await warningService.deleteStudentWarning(studentId, warningId, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, { message: "Đã xoá cảnh cáo" });
}

export async function getMyWarnings(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const warnings = await warningService.getMyWarnings(actor.id);
  sendSuccess(res, warnings);
}

export async function acknowledgeWarning(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const warningId = req.params.warningId as string;
  const warning = await warningService.acknowledgeWarning(warningId, actor.id);
  sendSuccess(res, warning);
}
