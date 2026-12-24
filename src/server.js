import env from "./config/env.js";
import connectDatabase, { disconnectDatabase } from "./config/db.js";
import app from "./app.js";
import {
  startAssignmentExpiryWorker,
  stopAssignmentExpiryWorker,
} from "./jobs/assignmentExpiryWorker.js";
import logger from "./utils/logger.js";

let server;

const shutdown = async (signal) => {
  logger.info({ signal }, "Shutdown signal received");
  stopAssignmentExpiryWorker();

  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }

  await disconnectDatabase();
  process.exit(0);
};

const startServer = async () => {
  await connectDatabase();
  startAssignmentExpiryWorker();

  server = app.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, env: env.NODE_ENV },
      "Green Valley Eggs server running"
    );
  });
};

if (!process.env.VERCEL) {
  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });

  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "Unhandled promise rejection");
  });

  process.on("uncaughtException", (error) => {
    logger.fatal({ err: error }, "Uncaught exception");
    process.exit(1);
  });

  startServer().catch((error) => {
    logger.fatal({ err: error }, "Failed to start server");
    process.exit(1);
  });
}

export default app;
