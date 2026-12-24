import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import env, { getAllowedOrigins } from "./config/env.js";
import connectDatabase from "./config/db.js";
import { csrfProtection } from "./middleware/csrfProtection.js";
import requestLogger from "./middleware/requestLogger.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import apiRouter from "./routes/index.js";

const defaultServerlessEnsureDatabase = async (req) => {
  const path = req.path || req.originalUrl || "";
  if (path === "/api/auth/csrf") {
    return;
  }
  if (path === "/api/health") {
    try {
      await connectDatabase();
    } catch {
      // Allow /api/health to report database readyState cleanly
    }
    return;
  }
  await connectDatabase();
};

export const createApp = ({ ensureDatabase = null } = {}) => {
  const app = express();
  const allowedOrigins = getAllowedOrigins(env.FRONTEND_URL);

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet());

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      exposedHeaders: ["X-CSRF-Token", "Content-Disposition"],
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true, limit: "1mb" }));
  app.use(requestLogger);

  const resolveDatabase =
    ensureDatabase ||
    (process.env.VERCEL && env.NODE_ENV !== "test"
      ? defaultServerlessEnsureDatabase
      : null);

  if (resolveDatabase) {
    app.use(async (req, _res, next) => {
      try {
        await resolveDatabase(req);
        return next();
      } catch (error) {
        return next(error);
      }
    });
  }

  app.use(csrfProtection);

  app.use("/api", apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};

const app = createApp();

export default app;
