import crypto from "node:crypto";
import logger from "../utils/logger.js";

/**
 * Attaches a per-request correlation ID and logs completed HTTP requests cleanly.
 */
const requestLogger = (req, res, next) => {
  const startedAt = process.hrtime.bigint();
  const requestId = req.get("x-request-id") || crypto.randomUUID();

  req.id = requestId;
  res.setHeader("X-Request-Id", requestId);

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const logPayload = {
      requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
    };

    if (res.statusCode >= 500) {
      logger.error(logPayload, "HTTP request failed");
    } else if (res.statusCode >= 400) {
      logger.warn(logPayload, "HTTP request completed with client error");
    } else {
      logger.info(logPayload, "HTTP request completed");
    }
  });

  next();
};

export default requestLogger;
