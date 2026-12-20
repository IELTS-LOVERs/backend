import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import { aiQuotaService } from "./ai-quota.service.js";
import {
  cancelAiJob,
  getAiHealth,
  getAiJobForUser,
  getSettings,
  getUsageReport,
  updateSettings,
} from "./ai-gateway.service.js";
import type { GetAiUsageQuery, UpdateAiSettingsInput } from "./ai-gateway.validation.js";

export async function getAiJobController(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const job = await getAiJobForUser(req.params.id as string, actor);
  sendSuccess(res, job);
}

export async function getMyAiQuotaController(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const usage = await aiQuotaService.getUsage(actor.id);
  sendSuccess(res, usage);
}

export async function getAdminAiSettingsController(_req: Request, res: Response): Promise<void> {
  const settings = await getSettings();
  sendSuccess(res, settings);
}

export async function updateAdminAiSettingsController(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const updated = await updateSettings(req.body as UpdateAiSettingsInput, actor.id);
  sendSuccess(res, updated);
}

export async function getAdminAiUsageController(req: Request, res: Response): Promise<void> {
  const report = await getUsageReport(req.query as unknown as GetAiUsageQuery);
  sendSuccess(res, report);
}

export async function cancelAdminAiJobController(req: Request, res: Response): Promise<void> {
  const cancelled = await cancelAiJob(req.params.id as string);
  sendSuccess(res, cancelled);
}

export async function getAdminAiHealthController(_req: Request, res: Response): Promise<void> {
  const health = await getAiHealth();
  sendSuccess(res, health);
}
