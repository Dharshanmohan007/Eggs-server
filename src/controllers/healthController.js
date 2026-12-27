import { getDatabaseStatus } from "../config/db.js";
import { sendSuccess } from "../utils/apiResponse.js";

export const getHealthStatus = (req, res) => {
  const database = getDatabaseStatus();
  const isHealthy = database.readyState === 1;
  const query = req.validatedQuery || req.query;
  const requireDb = query?.strict === "true";

  const statusCode = requireDb && !isHealthy ? 503 : 200;

  return sendSuccess(res, {
    statusCode,
    message: "Green Valley Eggs API is running",
    data: {
      status: isHealthy ? "ok" : "degraded",
      service: "eggs-server",
      database: {
        readyState: database.readyState,
        state: database.state,
      },
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
};
