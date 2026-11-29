import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "./app.js";
import { minioClient } from "./config/minio.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describe("GET /api/health", () => {
  const originalDatabase = mongoose.connection.db;

  afterEach(() => {
    mongoose.connection.db = originalDatabase;
    vi.restoreAllMocks();
  });

  it("pings MongoDB and checks the configured S3 bucket", async () => {
    const ping = vi.fn().mockResolvedValue({ ok: 1 });
    mongoose.connection.db = { admin: () => ({ ping }) } as unknown as typeof originalDatabase;
    const bucketExists = vi.spyOn(minioClient, "bucketExists").mockResolvedValue(true);
    const response = await fetch(`${baseUrl}/api/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { status: "ok", services: {
      database: { status: "ok", latencyMs: expect.any(Number) },
      storage: { status: "ok", latencyMs: expect.any(Number) },
    } } });
    expect(ping).toHaveBeenCalledOnce();
    expect(bucketExists).toHaveBeenCalledOnce();
  });

  it("reports a degraded dependency without discarding the healthy probe", async () => {
    mongoose.connection.db = { admin: () => ({ ping: vi.fn().mockRejectedValue(new Error("Unavailable")) }) } as unknown as typeof originalDatabase;
    vi.spyOn(minioClient, "bucketExists").mockResolvedValue(true);
    const response = await fetch(`${baseUrl}/api/health`);
    expect(await response.json()).toMatchObject({ success: true, data: { status: "degraded", services: {
      database: { status: "down", latencyMs: expect.any(Number) },
      storage: { status: "ok", latencyMs: expect.any(Number) },
    } } });
  });
});

describe("POST /api/auth/register", () => {
  it("rejects an invalid payload with VALIDATION_ERROR before touching the DB", async () => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", password: "123" }),
    });
    const body = (await response.json()) as { success: boolean; error: { code: string } };

    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("unknown endpoint", () => {
  it("returns NOT_FOUND envelope", async () => {
    const response = await fetch(`${baseUrl}/api/does-not-exist`);
    const body = (await response.json()) as { success: boolean; error: { code: string } };

    expect(response.status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
  });
});
