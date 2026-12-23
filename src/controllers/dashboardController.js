import { getAdminDashboardMetrics } from "../services/dashboardService.js";
import { sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getDashboard = asyncHandler(async (req, res) => {
  const metrics = await getAdminDashboardMetrics(req.user);

  return sendSuccess(res, {
    message: "Admin dashboard metrics retrieved",
    data: metrics,
  });
});
