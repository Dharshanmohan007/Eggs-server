import { getDatabaseStatus } from "../config/db.js";
import { sendSuccess } from "../utils/apiResponse.js";

export const getHealthStatus = (req, res) => {
  const database = getDatabaseStatus();
  const isHealthy = database.readyState === 1;
  const requireDb = req.query.strict === "true";

  const statusCode = requireDb && !isHealthy ? 503 : 200;

  return sendSuccess(res, {
    statusCode,
    message: "Green Valley Eggs API is running",
    data: {
      status: isHealthy ? "ok" : "degraded",
      service: "eggs-server",
      database,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
};
