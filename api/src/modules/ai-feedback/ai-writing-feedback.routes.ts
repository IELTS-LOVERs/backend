import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { createRateLimiter } from "../../common/middlewares/rateLimiter.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as aiWritingFeedbackController from "./ai-writing-feedback.controller.js";
import {
  GetWritingFeedbackSchema,
  RequestWritingFeedbackSchema,
} from "./ai-writing-feedback.validation.js";

const router = Router();

router.post(
  "/writing",
  authenticate,
  createRateLimiter(15, 60_000),
  validate(RequestWritingFeedbackSchema),
  aiWritingFeedbackController.requestFeedback
);

router.get(
  "/writing/:attemptId",
  authenticate,
  validate(GetWritingFeedbackSchema),
  aiWritingFeedbackController.getFeedback
);

export { router as aiFeedbackRoutes };
export default router;
