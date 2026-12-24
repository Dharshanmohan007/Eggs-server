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
  env.NODE_ENV === "development" && !process.env.VERCEL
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
      "passwordResetTokenHash",
      "activationToken",
      "activationTokenHash",
      "activationUrl",
      "activationPath",
      "MONGODB_URI",
      "JWT_ACCESS_SECRET",
      "JWT_REFRESH_SECRET",
      "CLOUDINARY_API_KEY",
      "CLOUDINARY_API_SECRET",
      "api_key",
      "api_secret",
      "signature",
      "signedUrl",
      "secure_url",
      "url",
      "*.password",
      "*.token",
      "*.refreshToken",
      "*.passwordResetTokenHash",
      "*.activationToken",
      "*.activationTokenHash",
      "*.activationUrl",
      "*.activationPath",
      "*.api_key",
      "*.api_secret",
      "*.signature",
      "*.signedUrl",
      "*.secure_url",
      "*.url",
    ],
    censor: "[REDACTED]",
  },
  ...(transport ? { transport } : {}),
});

export default logger;
