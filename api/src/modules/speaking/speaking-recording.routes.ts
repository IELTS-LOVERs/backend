import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as recordingController from "./speaking-recording.controller.js";
import {
  MAX_RECORDING_BYTES,
  MAX_RECORDING_DURATION_MS,
} from "./speaking-recording.service.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, "ID không hợp lệ");

const PresignRecordingSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    questionId: objectIdSchema,
    mimeType: z.string().trim().min(1, "Thiếu mimeType"),
    size: z.number().positive().max(MAX_RECORDING_BYTES),
    durationMs: z
      .number()
      .min(0)
      .max(MAX_RECORDING_DURATION_MS)
      .optional(),
  }),
});

const ConfirmRecordingSchema = z.object({
  params: z.object({
    id: objectIdSchema,
    recordingId: objectIdSchema,
  }),
  body: z
    .object({
      durationMs: z
        .number()
        .min(0)
        .max(MAX_RECORDING_DURATION_MS)
        .optional(),
      speechActivity: z
        .array(
          z
            .object({
              start: z.number().min(0),
              end: z.number().min(0),
            })
            .refine((s) => s.end >= s.start, {
              message: "Khoảng speechActivity không hợp lệ.",
            })
        )
        .max(500)
        .optional(),
      select: z.boolean().optional(),
    })
    .optional(),
});

const SelectRecordingSchema = z.object({
  params: z.object({
    id: objectIdSchema,
    recordingId: objectIdSchema,
  }),
});

const ListRecordingsSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

const router = Router({ mergeParams: true });

router.post(
  "/presign",
  authenticate,
  requireRoles("student"),
  validate(PresignRecordingSchema),
  recordingController.presign
);

router.post(
  "/:recordingId/confirm",
  authenticate,
  requireRoles("student"),
  validate(ConfirmRecordingSchema),
  recordingController.confirm
);

router.patch(
  "/:recordingId/select",
  authenticate,
  requireRoles("student"),
  validate(SelectRecordingSchema),
  recordingController.select
);

router.get(
  "/",
  authenticate,
  requireRoles("student", "teacher", "admin"),
  validate(ListRecordingsSchema),
  recordingController.list
);

export { router as speakingRecordingRoutes };
export default router;
