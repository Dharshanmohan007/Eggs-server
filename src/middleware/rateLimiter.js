import { rateLimit } from "express-rate-limit";
import env from "../config/env.js";
import AppError from "../utils/AppError.js";

export const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  max = 20,
  message = "Too many requests from this IP, please try again later.",
} = {}) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: () =>
      env.NODE_ENV === "test" && process.env.ENABLE_TEST_RATE_LIMIT !== "true",
    handler: (_req, _res, next) => {
      next(AppError.tooManyRequests(message));
    },
  });

export const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many login attempts. Please try again in 15 minutes.",
});

export const signupRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: "Too many registration requests. Please try again later.",
});

export const passwordResetRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: "Too many password reset requests. Please try again later.",
});
