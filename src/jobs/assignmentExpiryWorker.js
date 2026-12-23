import crypto from "node:crypto";
import mongoose from "mongoose";
import env from "../config/env.js";
import { expireOverdueAssignments } from "../services/deliveryService.js";
import logger from "../utils/logger.js";

const workerLockSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    ownerId: { type: String, required: true },
    lockedUntil: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false }
);

const WorkerLock =
  mongoose.models.WorkerLock || mongoose.model("WorkerLock", workerLockSchema);

const WORKER_ID = crypto.randomUUID();
const LOCK_NAME = "assignment_expiry_worker";
const DEFAULT_INTERVAL_MS = 60_000;
const LEASE_MS = 55_000;

let timerHandle = null;
let isRunning = false;

const acquireLease = async () => {
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + LEASE_MS);

  try {
    const acquired = await WorkerLock.findOneAndUpdate(
      {
        _id: LOCK_NAME,
        $or: [{ lockedUntil: { $lte: now } }, { ownerId: WORKER_ID }],
      },
      {
        $set: {
          ownerId: WORKER_ID,
          lockedUntil,
        },
      },
      {
        upsert: true,
        returnDocument: "after",
      }
    );

    return Boolean(acquired && acquired.ownerId === WORKER_ID);
  } catch (error) {
    if (error?.code === 11000) {
      return false;
    }
    throw error;
  }
};

export const runAssignmentExpirySweep = async () => {
  if (isRunning) return { skipped: true, reason: "IN_FLIGHT" };
  isRunning = true;

  try {
    const hasLease = await acquireLease();
    if (!hasLease) {
      return { skipped: true, reason: "LOCK_HELD_BY_ANOTHER_INSTANCE" };
    }

    const result = await expireOverdueAssignments({
      source: "SCHEDULED_EXPIRY_WORKER",
      limit: 50,
    });

    if (result.processedCount > 0) {
      logger.info(
        { processedCount: result.processedCount },
        "Processed overdue delivery assignment expiries"
      );
    }

    return result;
  } catch (error) {
    logger.error({ err: error }, "Assignment expiry worker sweep failed");
    return { skipped: false, error: error.message };
  } finally {
    isRunning = false;
  }
};

export const startAssignmentExpiryWorker = (
  intervalMs = DEFAULT_INTERVAL_MS
) => {
  if (env.ENABLE_ASSIGNMENT_EXPIRY_WORKER !== "true") {
    logger.debug(
      "Assignment expiry background worker disabled (ENABLE_ASSIGNMENT_EXPIRY_WORKER=false)"
    );
    return null;
  }

  if (timerHandle) return timerHandle;

  timerHandle = setInterval(() => {
    void runAssignmentExpirySweep();
  }, intervalMs);

  if (typeof timerHandle.unref === "function") {
    timerHandle.unref();
  }

  logger.info(
    { intervalMs, expiryMinutes: env.ASSIGNMENT_EXPIRY_MINUTES },
    "Started coordinated assignment expiry background worker"
  );

  return timerHandle;
};

export const stopAssignmentExpiryWorker = () => {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
};
