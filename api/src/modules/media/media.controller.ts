import { requireUser } from "../../common/middlewares/auth.middleware.js";
import type { Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as mediaService from "./media.service.js";
import type {
  ListMediaQuery,
  PresignAvatarUploadBody,
  PresignUploadBody,
} from "./media.validation.js";


export async function presignUpload(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as PresignUploadBody;
  const result = await mediaService.createPresignedUpload(body, user.id);
  sendSuccess(res, result);
}

export async function presignAvatarUpload(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as PresignAvatarUploadBody;
  const result = await mediaService.createAvatarPresignedUpload(body, user.id);
  sendSuccess(res, result);
}

export async function confirmUpload(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await mediaService.confirmUpload(id, user.id);
  sendSuccess(res, result);
}

export async function listMedia(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as ListMediaQuery;
  const result = await mediaService.listMedia(user.id, user.role, query);
  sendSuccess(res, result.items, 200, {
    page: result.page,
    limit: result.limit,
    total: result.total,
    totalPages: result.totalPages,
  });
}

export async function deleteMedia(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  await mediaService.deleteMedia(id, user.id, user.role);
  sendSuccess(res, { message: "Xóa media thành công" });
}
