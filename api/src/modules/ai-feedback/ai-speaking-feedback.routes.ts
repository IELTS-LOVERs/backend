import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { createRateLimiter } from "../../common/middlewares/rateLimiter.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as aiSpeakingFeedbackController from "./ai-speaking-feedback.controller.js";
import {
  GetSpeakingFeedbackSchema,
  RequestSpeakingFeedbackSchema,
} from "./ai-speaking-feedback.service.js";

const router = Router();

router.post(
  "/speaking",
  authenticate,
  createRateLimiter(15, 60_000),
  validate(RequestSpeakingFeedbackSchema),
  aiSpeakingFeedbackController.requestFeedback
);

router.get(
  "/speaking/:attemptId",
  authenticate,
  validate(GetSpeakingFeedbackSchema),
  aiSpeakingFeedbackController.getFeedback
);

export { router as aiSpeakingFeedbackRoutes };
export default router;
