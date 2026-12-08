import mongoose, { type Types } from "mongoose";
import { AppError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import {
  InAppNotificationModel,
  type IInAppNotification,
  type InAppNotificationType,
} from "./notification.model.js";
import type { ListNotificationsQuery } from "./notification.validation.js";

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

export function sanitizeNotificationLinkUrl(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return undefined;
  }
  return trimmed.slice(0, 500);
}

export interface NotifyUserInput {
  userId: string | Types.ObjectId;
  type: InAppNotificationType;
  title: string;
  body: string;
  linkUrl?: string;
  metadata?: Record<string, unknown>;
}

export function serializeNotification(
  doc: Pick<
    IInAppNotification,
    | "_id"
    | "type"
    | "title"
    | "body"
    | "linkUrl"
    | "isRead"
    | "readAt"
    | "metadata"
    | "createdAt"
  >
) {
  return {
    id: doc._id.toString(),
    type: doc.type,
    title: doc.title,
    body: doc.body,
    ...(doc.linkUrl ? { linkUrl: doc.linkUrl } : {}),
    isRead: Boolean(doc.isRead),
    readAt: doc.readAt ?? null,
    ...(doc.metadata ? { metadata: doc.metadata } : {}),
    createdAt: doc.createdAt,
  };
}

export async function notifyUser(input: NotifyUserInput): Promise<void> {
  try {
    if (!isModelMethodAvailable(InAppNotificationModel.create)) {
      return;
    }

    const userObjId =
      typeof input.userId === "string"
        ? new mongoose.Types.ObjectId(input.userId)
        : input.userId;
    const safeLink = sanitizeNotificationLinkUrl(input.linkUrl);

    await InAppNotificationModel.create({
      userId: userObjId,
      type: input.type,
      title: input.title.trim().slice(0, 200),
      body: input.body.trim().slice(0, 500),
      ...(safeLink ? { linkUrl: safeLink } : {}),
      isRead: false,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: new Date(),
    });
  } catch (err: unknown) {
    logger.warn("notifications.notify_user_failed", {
      type: input.type,
      userId: String(input.userId),
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function notifyUsersBulk(
  userIds: Array<string | Types.ObjectId>,
  payload: Omit<NotifyUserInput, "userId">
): Promise<void> {
  if (userIds.length === 0) return;
  try {
    const uniqueIds = Array.from(new Set(userIds.map((id) => String(id))));
    if (!isModelMethodAvailable(InAppNotificationModel.insertMany)) {
      if (isModelMethodAvailable(InAppNotificationModel.create)) {
        await Promise.all(
          uniqueIds.map((uid) => notifyUser({ ...payload, userId: uid }))
        );
      }
      return;
    }

    const safeLink = sanitizeNotificationLinkUrl(payload.linkUrl);
    const title = payload.title.trim().slice(0, 200);
    const body = payload.body.trim().slice(0, 500);
    const createdAt = new Date();

    await InAppNotificationModel.insertMany(
      uniqueIds.map((uid) => ({
        userId: new mongoose.Types.ObjectId(uid),
        type: payload.type,
        title,
        body,
        ...(safeLink ? { linkUrl: safeLink } : {}),
        isRead: false,
        ...(payload.metadata ? { metadata: payload.metadata } : {}),
        createdAt,
      })),
      { ordered: false }
    );
  } catch (err: unknown) {
    logger.warn("notifications.notify_bulk_failed", {
      type: payload.type,
      count: userIds.length,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function listNotifications(
  userId: string,
  query: ListNotificationsQuery
) {
  const userObjId = new mongoose.Types.ObjectId(userId);
  const filter: Record<string, unknown> = { userId: userObjId };
  if (query.unreadOnly) {
    filter.isRead = false;
  }

  const page = query.page ?? 1;
  const limit = query.limit ?? 20;

  const [docs, total, unreadCount] = await Promise.all([
    InAppNotificationModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    InAppNotificationModel.countDocuments(filter),
    InAppNotificationModel.countDocuments({ userId: userObjId, isRead: false }),
  ]);

  return {
    items: docs,
    unreadCount,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function markNotificationRead(userId: string, notificationId: string) {
  const updated = await InAppNotificationModel.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(notificationId),
      userId: new mongoose.Types.ObjectId(userId),
    },
    {
      $set: {
        isRead: true,
        readAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Không tìm thấy thông báo.");
  }

  return updated;
}

export async function markAllNotificationsRead(
  userId: string
): Promise<{ updatedCount: number }> {
  const res = await InAppNotificationModel.updateMany(
    {
      userId: new mongoose.Types.ObjectId(userId),
      isRead: false,
    },
    {
      $set: {
        isRead: true,
        readAt: new Date(),
      },
    }
  );

  return { updatedCount: res.modifiedCount ?? 0 };
}
