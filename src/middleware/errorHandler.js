import { ZodError } from "zod";
import env from "../config/env.js";
import AppError from "../utils/AppError.js";
import logger from "../utils/logger.js";

const formatZodIssues = (zodError) =>
  zodError.issues.map((issue) => ({
    field: issue.path.join(".") || "body",
    message: issue.message,
  }));

const normalizeError = (err) => {
  if (err instanceof AppError) {
    return err;
  }

  if (err instanceof ZodError) {
    return AppError.badRequest(
      "Request validation failed",
      "VALIDATION_ERROR",
      formatZodIssues(err)
    );
  }

  if (err?.code === "LIMIT_FILE_SIZE") {
    return AppError.badRequest(
      "Uploaded payment evidence file exceeds the maximum allowed size of 5 MB",
      "FILE_TOO_LARGE"
    );
  }

  if (err?.code === "LIMIT_UNEXPECTED_FILE") {
    return AppError.badRequest(
      "Unexpected file field or too many files uploaded",
      "INVALID_UPLOAD_FIELD"
    );
  }

  if (err?.type === "entity.parse.failed" && err instanceof SyntaxError) {
    return AppError.badRequest("Malformed JSON request body", "INVALID_JSON");
  }

  if (err?.name === "ValidationError" && err?.errors) {
    const details = Object.values(err.errors).map((item) => ({
      field: item.path,
      message: item.message,
    }));
    return AppError.badRequest(
      "Database validation failed",
      "VALIDATION_ERROR",
      details
    );
  }

  if (err?.name === "CastError") {
    return AppError.badRequest(
      `Invalid identifier for field "${err.path}"`,
      "INVALID_ID"
    );
  }

  if (err?.code === 11000) {
    const duplicateFields = err.keyPattern
      ? Object.keys(err.keyPattern)
      : ["resource"];
    return AppError.conflict(
      `Duplicate value for ${duplicateFields.join(", ")}`,
      "DUPLICATE_RESOURCE",
      duplicateFields.map((field) => ({ field, message: "Already exists" }))
    );
  }

  if (
    err?.code === 112 ||
    err?.codeName === "WriteConflict" ||
    err?.hasErrorLabel?.("TransientTransactionError")
  ) {
    return AppError.conflict(
      "A concurrent update conflicted with this operation. Please retry.",
      "CONCURRENT_MODIFICATION"
    );
  }

  return null;
};

export const notFoundHandler = (req, _res, next) => {
  next(
    AppError.notFound(
      `Endpoint not found: ${req.method} ${req.originalUrl}`,
      "ROUTE_NOT_FOUND"
    )
  );
};

// Express requires the 4-argument signature to recognize error middleware.
// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, _next) => {
  const normalized = normalizeError(err);
  const statusCode = normalized?.statusCode || 500;
  const code = normalized?.code || "INTERNAL_ERROR";
  const isServerError = statusCode >= 500;

  if (isServerError) {
    logger.error(
      {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl,
        err,
      },
      "Unhandled server error"
    );
  } else {
    logger.warn(
      {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl,
        statusCode,
        code,
      },
      normalized.message
    );
  }

  const responsePayload = {
    success: false,
    message:
      isServerError && env.NODE_ENV === "production"
        ? "An unexpected internal error occurred"
        : normalized?.message || err?.message || "Internal server error",
    error: {
      code,
      ...(normalized?.details ? { details: normalized.details } : {}),
    },
    ...(req.id ? { requestId: req.id } : {}),
  };

  if (env.NODE_ENV === "development" && isServerError && err?.stack) {
    responsePayload.error.stack = err.stack;
  }

  return res.status(statusCode).json(responsePayload);
};
