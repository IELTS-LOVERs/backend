import mongoose from "mongoose";
import { logger } from "../../common/utils/logger.js";
import { UserModel } from "./user.model.js";

const DEBOUNCE_MS = 5 * 60 * 1000;
const recentTouches = new Map<string, number>();

export async function touchUserLastActive(userId: string, now = new Date()): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const time = now.getTime();
  if (time - (recentTouches.get(userId) ?? -Infinity) < DEBOUNCE_MS) return;
  if (recentTouches.size >= 5000) {
    for (const [id, lastTouch] of recentTouches) {
      if (time - lastTouch >= DEBOUNCE_MS) recentTouches.delete(id);
    }
    if (recentTouches.size >= 5000) recentTouches.delete(recentTouches.keys().next().value!);
  }
  recentTouches.set(userId, time);
  try {
    await UserModel.updateOne({
      _id: userId,
      $or: [{ lastActiveAt: null }, { lastActiveAt: { $lte: new Date(time - DEBOUNCE_MS) } }],
    }, { $set: { lastActiveAt: now } }, { timestamps: false });
  } catch (error) {
    if (recentTouches.get(userId) === time) recentTouches.delete(userId);
    logger.warn("user.activity_update_failed", { userId, message: String(error) });
  }
}
