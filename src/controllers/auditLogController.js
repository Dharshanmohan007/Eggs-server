import { listAuditLogs } from "../services/auditService.js";
import { sendPaginated } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getAuditLogs = asyncHandler(async (req, res) => {
  const result = await listAuditLogs(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Audit logs retrieved successfully",
    data: result.logs,
    pagination: result.pagination,
  });
});
