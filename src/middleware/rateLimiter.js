import mongoose from "mongoose";
import { ipKeyGenerator, MemoryStore, rateLimit } from "express-rate-limit";
import env from "../config/env.js";
import RateLimitEntry from "../models/RateLimitEntry.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import logger from "../utils/logger.js";

/**
 * Serverless-compatible rate-limit store backed by MongoDB.
 * In production (or whenever failClosed resolves true), outages fail closed
 * (503 RATE_LIMIT_STORE_UNAVAILABLE) rather than silently downgrading to
 * non-shared per-instance MemoryStore rate limiting.
 */
export class MongoRateLimitStore {
  constructor({
    prefix = "rl",
    model = RateLimitEntry,
    isDatabaseConnected = () => mongoose.connection.readyState === 1,
    failClosed = () => env.NODE_ENV === "production",
  } = {}) {
    this.prefix = prefix;
    this.model = model;
    this.isDatabaseConnected = isDatabaseConnected;
    this.failClosed = failClosed;
    this.localKeys = false;
    this.windowMs = 15 * 60 * 1000;
    this.fallbackStore = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.fallbackStore.init(options);
  }

  #formatKey(key) {
    return `${this.prefix}:${key}`;
  }

  #shouldFailClosed() {
    return typeof this.failClosed === "function"
      ? Boolean(this.failClosed())
      : Boolean(this.failClosed);
  }

  async get(key) {
    if (!this.isDatabaseConnected()) {
      if (this.#shouldFailClosed()) {
        logger.error(
          { event: "RATE_LIMIT_STORE_UNAVAILABLE", prefix: this.prefix },
          "Persistent rate-limit store unavailable in production; blocking request"
        );
        throw AppError.serviceUnavailable(
          "Rate limiting service temporarily unavailable",
          "RATE_LIMIT_STORE_UNAVAILABLE"
        );
      }
      return this.fallbackStore.get(key);
    }

    try {
      const doc = await this.model.findById(this.#formatKey(key)).lean();
      if (!doc || !doc.resetTime || new Date(doc.resetTime) <= new Date()) {
        return undefined;
      }

      return {
        totalHits: Number(doc.hits || 0),
        resetTime: new Date(doc.resetTime),
      };
    } catch (err) {
      if (this.#shouldFailClosed()) {
        logger.error(
          { err, event: "RATE_LIMIT_STORE_ERROR", prefix: this.prefix },
          "Persistent rate-limit get failed in production; failing closed"
        );
        throw AppError.serviceUnavailable(
          "Rate limiting service temporarily unavailable",
          "RATE_LIMIT_STORE_UNAVAILABLE"
        );
      }
      logger.warn(
        { err, prefix: this.prefix },
        "Persistent rate-limit get failed; falling back to memory store"
      );
      return this.fallbackStore.get(key);
    }
  }

  async increment(key) {
    if (!this.isDatabaseConnected()) {
      if (this.#shouldFailClosed()) {
        logger.error(
          { event: "RATE_LIMIT_STORE_UNAVAILABLE", prefix: this.prefix },
          "Persistent rate-limit store unavailable in production; blocking request"
        );
        throw AppError.serviceUnavailable(
          "Rate limiting service temporarily unavailable",
          "RATE_LIMIT_STORE_UNAVAILABLE"
        );
      }
      return this.fallbackStore.increment(key);
    }

    const docId = this.#formatKey(key);
    const now = new Date();
    const nextReset = new Date(now.getTime() + this.windowMs);

    const runAtomicIncrement = async () =>
      this.model.findOneAndUpdate(
        { _id: docId },
        [
          {
            $set: {
              hits: {
                $cond: [
                  {
                    $or: [
                      { $eq: [{ $ifNull: ["$resetTime", null] }, null] },
                      { $lte: ["$resetTime", now] },
                    ],
                  },
                  1,
                  { $add: [{ $ifNull: ["$hits", 0] }, 1] },
                ],
              },
              resetTime: {
                $cond: [
                  {
                    $or: [
                      { $eq: [{ $ifNull: ["$resetTime", null] }, null] },
                      { $lte: ["$resetTime", now] },
                    ],
                  },
                  nextReset,
                  "$resetTime",
                ],
              },
            },
          },
        ],
        {
          upsert: true,
          returnDocument: "after",
          updatePipeline: true,
          lean: true,
        }
      );

    try {
      let doc;
      try {
        doc = await runAtomicIncrement();
      } catch (err) {
        // Retry once if two concurrent requests raced on first-hit upsert
        if (err?.code === 11000) {
          doc = await runAtomicIncrement();
        } else {
          throw err;
        }
      }

      return {
        totalHits: Math.max(1, Number(doc?.hits || 1)),
        resetTime: doc?.resetTime ? new Date(doc.resetTime) : nextReset,
      };
    } catch (err) {
      if (this.#shouldFailClosed()) {
        logger.error(
          { err, event: "RATE_LIMIT_STORE_ERROR", prefix: this.prefix },
          "Persistent rate-limit increment failed in production; failing closed"
        );
        throw AppError.serviceUnavailable(
          "Rate limiting service temporarily unavailable",
          "RATE_LIMIT_STORE_UNAVAILABLE"
        );
      }
      logger.warn(
        { err, prefix: this.prefix },
        "Persistent rate-limit increment failed; falling back to memory store"
      );
      return this.fallbackStore.increment(key);
    }
  }

  async decrement(key) {
    if (!this.isDatabaseConnected()) {
      return this.fallbackStore.decrement(key);
    }

    try {
      const now = new Date();
      await this.model.findOneAndUpdate(
        { _id: this.#formatKey(key), resetTime: { $gt: now } },
        [
          {
            $set: {
              hits: {
                $max: [{ $subtract: [{ $ifNull: ["$hits", 1] }, 1] }, 0],
              },
            },
          },
        ],
        { lean: true, updatePipeline: true }
      );
    } catch (err) {
      logger.warn(
        { err, prefix: this.prefix },
        "Persistent rate-limit decrement failed"
      );
    }
  }

  async resetKey(key) {
    await this.fallbackStore.resetKey(key);
    if (!this.isDatabaseConnected()) {
      return;
    }

    try {
      await this.model.deleteOne({ _id: this.#formatKey(key) });
    } catch (err) {
      logger.warn(
        { err, prefix: this.prefix },
        "Persistent rate-limit resetKey failed"
      );
    }
  }

  async resetAll() {
    await this.fallbackStore.resetAll();
    if (!this.isDatabaseConnected()) {
      return;
    }

    try {
      await this.model.deleteMany({
        _id: { $regex: `^${escapeRegex(this.prefix)}:` },
      });
    } catch (err) {
      logger.warn(
        { err, prefix: this.prefix },
        "Persistent rate-limit resetAll failed"
      );
    }
  }

  shutdown() {
    this.fallbackStore.shutdown();
  }
}

const resolveUserOrIpKey = (req) =>
  req.user?._id ? `user:${req.user._id.toString()}` : ipKeyGenerator(req.ip || "unknown");

export const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  max = 20,
  message = "Too many requests from this IP, please try again later.",
  prefix = "rl:default",
  keyByUser = false,
  store,
} = {}) => {
  const resolvedStore = store || new MongoRateLimitStore({ prefix });

  return rateLimit({
    windowMs,
    max,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    store: resolvedStore,
    ...(keyByUser ? { keyGenerator: resolveUserOrIpKey } : {}),
    skip: () =>
      env.NODE_ENV === "test" && process.env.ENABLE_TEST_RATE_LIMIT !== "true",
    handler: (_req, _res, next) => {
      next(AppError.tooManyRequests(message));
    },
  });
};

export const loginRateLimiter = createRateLimiter({
  prefix: "rl:login",
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many login attempts. Please try again in 15 minutes.",
});

export const signupRateLimiter = createRateLimiter({
  prefix: "rl:signup",
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: "Too many registration requests. Please try again later.",
});

export const passwordResetRateLimiter = createRateLimiter({
  prefix: "rl:pwreset",
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: "Too many password reset requests. Please try again later.",
});

export const refreshRateLimiter = createRateLimiter({
  prefix: "rl:refresh",
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "Too many session refresh requests. Please try again later.",
});

export const changePasswordRateLimiter = createRateLimiter({
  prefix: "rl:pwchange",
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyByUser: true,
  message: "Too many password change attempts. Please try again later.",
});

export const exportRateLimiter = createRateLimiter({
  prefix: "rl:export",
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyByUser: true,
  message: "Too many report export requests. Please try again later.",
});
