import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as notificationService from "./notification.service.js";
import type { ListNotificationsQuery } from "./notification.validation.js";

export async function listNotifications(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as ListNotificationsQuery;
  const result = await notificationService.listNotifications(user.id, query);
  sendSuccess(
    res,
    result.items.map(notificationService.serializeNotification),
    200,
    {
      ...result.pagination,
      unreadCount: result.unreadCount,
    }
  );
}

export async function markRead(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const updated = await notificationService.markNotificationRead(
    user.id,
    String(req.params.id)
  );
  sendSuccess(res, notificationService.serializeNotification(updated));
}

export async function markAllRead(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await notificationService.markAllNotificationsRead(user.id);
  sendSuccess(res, result);
}
