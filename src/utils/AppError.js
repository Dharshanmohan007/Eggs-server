/**
 * Operational error representing expected client, validation, auth, or business-rule failures.
 */
class AppError extends Error {
  constructor(
    message,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    details = null
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }

  static badRequest(message, code = "BAD_REQUEST", details = null) {
    return new AppError(message, 400, code, details);
  }

  static unauthorized(message = "Authentication required", code = "UNAUTHORIZED") {
    return new AppError(message, 401, code);
  }

  static forbidden(message = "Access denied", code = "FORBIDDEN") {
    return new AppError(message, 403, code);
  }

  static notFound(message = "Resource not found", code = "NOT_FOUND") {
    return new AppError(message, 404, code);
  }

  static conflict(message, code = "CONFLICT", details = null) {
    return new AppError(message, 409, code, details);
  }

  static tooManyRequests(
    message = "Too many requests, please try again later",
    code = "RATE_LIMIT_EXCEEDED"
  ) {
    return new AppError(message, 429, code);
  }

  static internal(
    message = "An unexpected internal error occurred",
    code = "INTERNAL_ERROR"
  ) {
    return new AppError(message, 500, code);
  }

  static serviceUnavailable(
    message = "Required service is temporarily unavailable",
    code = "SERVICE_UNAVAILABLE"
  ) {
    return new AppError(message, 503, code);
  }
}

export default AppError;
