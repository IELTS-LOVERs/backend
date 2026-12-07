import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { createRateLimiter } from "../../common/middlewares/rateLimiter.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as dictionaryController from "./dictionary.controller.js";
import { LookupQuerySchema, TranslateBodySchema } from "./dictionary.validation.js";

const router = Router();

router.get(
  "/lookup",
  authenticate,
  createRateLimiter(120, 60_000),
  validate(LookupQuerySchema),
  dictionaryController.lookup
);

router.post(
  "/translate",
  authenticate,
  createRateLimiter(30, 60_000),
  validate(TranslateBodySchema),
  dictionaryController.translate
);

export { router as dictionaryRoutes };
export default router;
