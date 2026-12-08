import { describe, expect, it } from "vitest";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
  type StandardErrorCode,
} from "./AppError.js";

describe("AppError and StandardErrorCode contracts", () => {
  it("constructs ServiceUnavailableError with HTTP 503 and errorCode", () => {
    const err = new ServiceUnavailableError("AI_DISABLED", "Tính năng AI đang tạm tắt.");
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err.statusCode).toBe(503);
    expect(err.errorCode).toBe("AI_DISABLED");
    expect(err.message).toBe("Tính năng AI đang tạm tắt.");
    expect(err.name).toBe("ServiceUnavailableError");
  });

  it("supports both single-argument message and (errorCode, message) on TooManyRequestsError", () => {
    const defaultErr = new TooManyRequestsError();
    expect(defaultErr.statusCode).toBe(429);
    expect(defaultErr.errorCode).toBe("TOO_MANY_REQUESTS");

    const rateLimitErr = new TooManyRequestsError("Quá nhiều yêu cầu. Vui lòng thử lại sau.");
    expect(rateLimitErr.statusCode).toBe(429);
    expect(rateLimitErr.errorCode).toBe("TOO_MANY_REQUESTS");
    expect(rateLimitErr.message).toBe("Quá nhiều yêu cầu. Vui lòng thử lại sau.");

    const quotaErr = new TooManyRequestsError(
      "AI_QUOTA_EXCEEDED",
      "Bạn đã hết lượt sử dụng AI hôm nay.",
      { feature: "writing_feedback" }
    );
    expect(quotaErr.statusCode).toBe(429);
    expect(quotaErr.errorCode).toBe("AI_QUOTA_EXCEEDED");
    expect(quotaErr.message).toBe("Bạn đã hết lượt sử dụng AI hôm nay.");
    expect(quotaErr.details).toEqual({ feature: "writing_feedback" });
  });

  it("includes all 17 Phase 0+ StandardErrorCode values and preserves MEDIA_IN_USE as 400", () => {
    const phaseErrors: Array<{ code: StandardErrorCode; err: AppError; status: number }> = [
      { code: "SCORE_HIDDEN", err: new ForbiddenError("SCORE_HIDDEN", "Điểm bị ẩn"), status: 403 },
      {
        code: "TEACHER_MODE_FORBIDDEN",
        err: new ForbiddenError("TEACHER_MODE_FORBIDDEN", "Không có quyền soạn đề"),
        status: 403,
      },
      { code: "AI_DISABLED", err: new ServiceUnavailableError("AI_DISABLED", "AI tắt"), status: 503 },
      {
        code: "AI_QUOTA_EXCEEDED",
        err: new TooManyRequestsError("AI_QUOTA_EXCEEDED", "Hết lượt AI"),
        status: 429,
      },
      {
        code: "AI_JOB_IN_PROGRESS",
        err: new ConflictError("AI_JOB_IN_PROGRESS", "Job đang chạy"),
        status: 409,
      },
      {
        code: "AI_PROVIDER_UNAVAILABLE",
        err: new ServiceUnavailableError("AI_PROVIDER_UNAVAILABLE", "Nhà cung cấp AI lỗi"),
        status: 503,
      },
      {
        code: "AI_INVALID_RESPONSE",
        err: new ServiceUnavailableError("AI_INVALID_RESPONSE", "AI trả về dữ liệu lỗi"),
        status: 503,
      },
      {
        code: "IMPORT_UNSUPPORTED_FILE",
        err: new BadRequestError("IMPORT_UNSUPPORTED_FILE", "Định dạng không hỗ trợ"),
        status: 400,
      },
      {
        code: "IMPORT_PARSE_FAILED",
        err: new BadRequestError("IMPORT_PARSE_FAILED", "Không đọc được tệp"),
        status: 400,
      },
      {
        code: "IMPORT_ALREADY_COMMITTED",
        err: new ConflictError("IMPORT_ALREADY_COMMITTED", "Đã tạo đề"),
        status: 409,
      },
      {
        code: "REVISION_CONFLICT",
        err: new ConflictError("REVISION_CONFLICT", "Xung đột phiên bản"),
        status: 409,
      },
      {
        code: "RECORDING_INVALID",
        err: new BadRequestError("RECORDING_INVALID", "Bản ghi không hợp lệ"),
        status: 400,
      },
      {
        code: "LESSON_STEP_UNAVAILABLE",
        err: new BadRequestError("LESSON_STEP_UNAVAILABLE", "Bước học chưa khả dụng"),
        status: 400,
      },
      {
        code: "DISCUSSION_LOCKED",
        err: new ForbiddenError("DISCUSSION_LOCKED", "Thảo luận đã khoá"),
        status: 403,
      },
      {
        code: "PLACEMENT_ALREADY_COMPLETED",
        err: new ConflictError("PLACEMENT_ALREADY_COMPLETED", "Đã hoàn thành kiểm tra đầu vào"),
        status: 409,
      },
      {
        code: "PLAN_INPUT_INVALID",
        err: new BadRequestError("PLAN_INPUT_INVALID", "Thông số lộ trình không hợp lệ"),
        status: 400,
      },
      {
        code: "COURSE_LESSON_LOCKED",
        err: new ForbiddenError("COURSE_LESSON_LOCKED", "Bài học đang bị khoá"),
        status: 403,
      },
    ];

    expect(phaseErrors).toHaveLength(17);
    for (const item of phaseErrors) {
      expect(item.err.errorCode).toBe(item.code);
      expect(item.err.statusCode).toBe(item.status);
    }

    const mediaInUse = new BadRequestError("MEDIA_IN_USE", "Đang sử dụng");
    expect(mediaInUse.statusCode).toBe(400);
    expect(mediaInUse.errorCode).toBe("MEDIA_IN_USE");
  });

  it("includes all Phase 10 and Phase 11 StandardErrorCode values", () => {
    const dot4Errors: Array<{ code: StandardErrorCode; err: AppError; status: number }> = [
      { code: "BILLING_PLAN_NOT_FOUND", err: new BadRequestError("BILLING_PLAN_NOT_FOUND", "Không tìm thấy gói"), status: 400 },
      { code: "BILLING_PLAN_INACTIVE", err: new BadRequestError("BILLING_PLAN_INACTIVE", "Gói tạm ngừng"), status: 400 },
      { code: "ORDER_NOT_FOUND", err: new BadRequestError("ORDER_NOT_FOUND", "Không tìm thấy đơn"), status: 400 },
      { code: "ORDER_EXPIRED", err: new BadRequestError("ORDER_EXPIRED", "Đơn hết hạn"), status: 400 },
      { code: "ORDER_ALREADY_PAID", err: new ConflictError("ORDER_ALREADY_PAID", "Đơn đã thanh toán"), status: 409 },
      { code: "ORDER_CANCEL_FORBIDDEN", err: new BadRequestError("ORDER_CANCEL_FORBIDDEN", "Không thể hủy đơn"), status: 400 },
      { code: "WEBHOOK_SIGNATURE_INVALID", err: new UnauthorizedError("WEBHOOK_SIGNATURE_INVALID", "Sai chữ ký"), status: 401 },
      { code: "TEACHER_GRADING_ALREADY_REQUESTED", err: new ConflictError("TEACHER_GRADING_ALREADY_REQUESTED", "Đã yêu cầu"), status: 409 },
      { code: "TEACHER_GRADING_NOT_ELIGIBLE", err: new BadRequestError("TEACHER_GRADING_NOT_ELIGIBLE", "Không đủ điều kiện"), status: 400 },
      { code: "INSUFFICIENT_GRADING_CREDITS", err: new ForbiddenError("INSUFFICIENT_GRADING_CREDITS", "Hết lượt"), status: 403 },
      { code: "COURSE_NOT_FOUND", err: new BadRequestError("COURSE_NOT_FOUND", "Không thấy khóa học"), status: 400 },
      { code: "COURSE_NOT_PUBLISHED", err: new ForbiddenError("COURSE_NOT_PUBLISHED", "Chưa xuất bản"), status: 403 },
      { code: "COURSE_ALREADY_ENROLLED", err: new ConflictError("COURSE_ALREADY_ENROLLED", "Đã ghi danh"), status: 409 },
      { code: "COURSE_NOT_ENROLLED", err: new ForbiddenError("COURSE_NOT_ENROLLED", "Chưa ghi danh"), status: 403 },
      { code: "COURSE_SLUG_CONFLICT", err: new ConflictError("COURSE_SLUG_CONFLICT", "Trùng slug"), status: 409 },
      { code: "COURSE_LESSON_NOT_FOUND", err: new BadRequestError("COURSE_LESSON_NOT_FOUND", "Không thấy bài"), status: 400 },
      { code: "COURSE_PDF_NOT_FOUND", err: new BadRequestError("COURSE_PDF_NOT_FOUND", "Không thấy PDF"), status: 400 },
      { code: "GOOGLE_AUTH_NOT_CONFIGURED", err: new ServiceUnavailableError("GOOGLE_AUTH_NOT_CONFIGURED", "Chưa cấu hình Google"), status: 503 },
      { code: "GOOGLE_TOKEN_INVALID", err: new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Token Google lỗi"), status: 401 },
      { code: "GOOGLE_EMAIL_UNVERIFIED", err: new UnauthorizedError("GOOGLE_EMAIL_UNVERIFIED", "Email chưa xác thực"), status: 401 },
      { code: "NOTIFICATION_NOT_FOUND", err: new BadRequestError("NOTIFICATION_NOT_FOUND", "Không thấy thông báo"), status: 400 },
    ];

    expect(dot4Errors).toHaveLength(21);
    for (const item of dot4Errors) {
      expect(item.err.errorCode).toBe(item.code);
      expect(item.err.statusCode).toBe(item.status);
    }
  });
});
