import type { Request, Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import * as authService from "./auth.service.js";
import { logout, REFRESH_COOKIE_PATH } from "./auth.controller.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("auth.controller logout (BE-MED-05)", () => {
  it("clears refresh cookie with matching options and sets Clear-Site-Data to cookies only", async () => {
    vi.spyOn(authService, "logout").mockResolvedValueOnce(undefined);

    const req = {
      cookies: { refreshToken: "tok" },
    } as unknown as Request;

    const clearCookie = vi.fn();
    const setHeader = vi.fn();
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const res = {
      clearCookie,
      setHeader,
      status,
    } as unknown as Response;

    await logout(req, res);

    expect(clearCookie).toHaveBeenCalledWith("refreshToken", {
      httpOnly: true,
      secure: env.NODE_ENV === "production",
      sameSite: "strict",
      path: REFRESH_COOKIE_PATH,
    });
    expect(setHeader).toHaveBeenCalledWith("Clear-Site-Data", '"cookies"');
  });
});
