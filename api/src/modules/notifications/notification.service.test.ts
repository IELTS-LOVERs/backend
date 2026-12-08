import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InAppNotificationModel } from "./notification.model.js";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notifyUser,
  sanitizeNotificationLinkUrl,
} from "./notification.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("notification.model indexes & linkUrl sanitization", () => {
  it("defines 90-day TTL index and compound unread lookup index", () => {
    const indexes = InAppNotificationModel.schema.indexes();
    const hasTtl = indexes.some(
      ([fields, opts]) =>
        fields.createdAt === 1 && opts?.expireAfterSeconds === 7_776_000
    );
    const hasCompound = indexes.some(
      ([fields]) =>
        fields.userId === 1 && fields.isRead === 1 && fields.createdAt === -1
    );
    expect(hasTtl).toBe(true);
    expect(hasCompound).toBe(true);
  });

  it("allows safe relative app paths and strips external/protocol-relative URLs", () => {
    expect(sanitizeNotificationLinkUrl("/student/results/123")).toBe("/student/results/123");
    expect(sanitizeNotificationLinkUrl("https://evil.com/phish")).toBeUndefined();
    expect(sanitizeNotificationLinkUrl("//evil.com/phish")).toBeUndefined();
    expect(sanitizeNotificationLinkUrl("javascript:alert(1)")).toBeUndefined();
  });
});

describe("notification.service", () => {
  it("notifyUser persists sanitized notification and never throws when DB create fails", async () => {
    const userId = new mongoose.Types.ObjectId();
    const createSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    await notifyUser({
      userId,
      type: "grading_done",
      title: "  Giáo viên đã chấm xong bài Writing  ",
      body: "Bạn có thể xem nhận xét chi tiết trong bài làm.",
      linkUrl: "/student/results/abc",
      metadata: { attemptId: "abc" },
    });

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        type: "grading_done",
        title: "Giáo viên đã chấm xong bài Writing",
        linkUrl: "/student/results/abc",
        isRead: false,
      })
    );

    vi.spyOn(InAppNotificationModel, "create").mockRejectedValueOnce(
      new Error("DB write error")
    );
    await expect(
      notifyUser({
        userId,
        type: "system",
        title: "Thông báo",
        body: "Nội dung",
      })
    ).resolves.toBeUndefined();
  });

  it("listNotifications filters by userId/unreadOnly and returns unreadCount", async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const docs = [
      {
        _id: new mongoose.Types.ObjectId(),
        userId: new mongoose.Types.ObjectId(userId),
        type: "billing_paid",
        title: "Thanh toán thành công",
        body: "Gói PRO đã được kích hoạt.",
        isRead: false,
        createdAt: new Date(),
      },
    ];

    const findSpy = vi.spyOn(InAppNotificationModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        skip: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce(docs),
          }),
        }),
      }),
    } as never);
    const countSpy = vi
      .spyOn(InAppNotificationModel, "countDocuments")
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(3);

    const res = await listNotifications(userId, {
      page: 1,
      limit: 20,
      unreadOnly: true,
    });

    expect(findSpy).toHaveBeenCalledWith({
      userId: new mongoose.Types.ObjectId(userId),
      isRead: false,
    });
    expect(countSpy).toHaveBeenCalledTimes(2);
    expect(res.items).toHaveLength(1);
    expect(res.unreadCount).toBe(3);
    expect(res.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 1,
      totalPages: 1,
    });
  });

  it("markNotificationRead updates owned notification and throws 404 NOTIFICATION_NOT_FOUND otherwise", async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const notifId = new mongoose.Types.ObjectId().toString();
    const updatedDoc = {
      _id: new mongoose.Types.ObjectId(notifId),
      isRead: true,
      readAt: new Date(),
    };

    const updateSpy = vi
      .spyOn(InAppNotificationModel, "findOneAndUpdate")
      .mockResolvedValueOnce(updatedDoc as never)
      .mockResolvedValueOnce(null);

    const updated = await markNotificationRead(userId, notifId);
    expect(updated).toEqual(updatedDoc);
    expect(updateSpy).toHaveBeenCalledWith(
      {
        _id: new mongoose.Types.ObjectId(notifId),
        userId: new mongoose.Types.ObjectId(userId),
      },
      expect.objectContaining({
        $set: expect.objectContaining({ isRead: true }),
      }),
      expect.objectContaining({ returnDocument: "after" })
    );

    await expect(markNotificationRead(userId, notifId)).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "NOTIFICATION_NOT_FOUND",
    });
  });

  it("markAllNotificationsRead marks all unread notifications for user", async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const spy = vi
      .spyOn(InAppNotificationModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 4 } as never);

    const result = await markAllNotificationsRead(userId);
    expect(spy).toHaveBeenCalledWith(
      {
        userId: new mongoose.Types.ObjectId(userId),
        isRead: false,
      },
      expect.objectContaining({
        $set: expect.objectContaining({ isRead: true }),
      })
    );
    expect(result).toEqual({ updatedCount: 4 });
  });
});
