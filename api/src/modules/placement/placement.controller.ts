import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as placementService from "./placement.service.js";
import type {
  CreatePlacementInvitationsBody,
  ListPlacementInvitationsQuery,
  StartPlacementBody,
  UpdatePlacementInvitationBody,
} from "./placement.validation.js";

export async function getCurrentPlacement(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const data = await placementService.getCurrentPlacement(user.id);
  sendSuccess(res, data);
}

export async function startPlacement(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const data = await placementService.startPlacement(
    user.id,
    req.body as StartPlacementBody
  );
  sendSuccess(res, data);
}

export async function getPlacementResult(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.attemptId as string;
  const data = await placementService.getPlacementResultByAttemptId(
    attemptId,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, data);
}

export async function listPlacementInvitations(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as ListPlacementInvitationsQuery;
  const data = await placementService.listPlacementInvitations(
    { id: user.id, role: user.role },
    query
  );
  sendSuccess(res, data);
}

export async function createPlacementInvitations(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const result = await placementService.createPlacementInvitations(
    { id: user.id, role: user.role },
    req.body as CreatePlacementInvitationsBody
  );
  sendSuccess(res, result, 201);
}

export async function updatePlacementInvitation(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await placementService.updatePlacementInvitation(
    id,
    { id: user.id, role: user.role },
    req.body as UpdatePlacementInvitationBody
  );
  sendSuccess(res, result);
}
