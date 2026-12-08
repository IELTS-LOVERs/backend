import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { authLimiter } from "../../common/middlewares/rateLimiter.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as authController from "./auth.controller.js";
import {
  ChangePasswordSchema,
  GoogleAuthSchema,
  LoginSchema,
  RegisterSchema,
} from "./auth.validation.js";

const router = Router();

router.post("/register", validate(RegisterSchema), authController.register);
router.post("/login", authLimiter, validate(LoginSchema), authController.login);
router.post("/google", authLimiter, validate(GoogleAuthSchema), authController.googleLogin);
router.post("/refresh", authController.refresh);
router.post("/logout", authController.logout);
router.post(
  "/change-password",
  authenticate,
  validate(ChangePasswordSchema),
  authController.changePassword
);

export { router as authRoutes };
export default router;
