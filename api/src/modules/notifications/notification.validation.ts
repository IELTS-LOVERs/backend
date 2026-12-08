import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export const ListNotificationsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    unreadOnly: z
      .union([z.boolean(), z.enum(["1", "true", "0", "false"])])
      .transform((val) => val === true || val === "1" || val === "true")
      .optional(),
  }),
});

export const NotificationIdParamSchema = z.object({
  params: z.object({
    id: z.string().trim().regex(OBJECT_ID_REGEX, "ID thông báo không hợp lệ"),
  }),
});

export type ListNotificationsQuery = z.infer<typeof ListNotificationsSchema>["query"];
