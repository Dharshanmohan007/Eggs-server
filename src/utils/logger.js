import pino from "pino";
import env from "../config/env.js";

const resolveLevel = () => {
  if (env.LOG_LEVEL) {
    return env.LOG_LEVEL;
  }
  if (env.NODE_ENV === "test") {
    return "silent";
  }
  return env.NODE_ENV === "production" ? "info" : "debug";
};

const transport =
  env.NODE_ENV === "development"
    ? {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:yyyy-mm-dd HH:MM:ss",
          ignore: "pid,hostname",
        },
      }
    : undefined;

const logger = pino({
  level: resolveLevel(),
  base: { service: "eggs-server" },
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "req.headers['x-csrf-token']",
      "res.headers['set-cookie']",
      "password",
      "confirmPassword",
      "currentPassword",
      "newPassword",
      "token",
      "refreshToken",
      "invitationToken",
      "MONGODB_URI",
      "JWT_ACCESS_SECRET",
      "JWT_REFRESH_SECRET",
      "*.password",
      "*.token",
      "*.refreshToken",
    ],
    censor: "[REDACTED]",
  },
  ...(transport ? { transport } : {}),
});

export default logger;
