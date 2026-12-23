import AuditLog from "../models/AuditLog.js";
import { escapeRegex } from "../utils/duration.js";
import logger from "../utils/logger.js";

export const recordAuditLog = async ({
  userId = null,
  action,
  module,
  entityType,
  entityId = null,
  description,
  metadata = {},
  ipAddress = null,
  session = null,
  throwOnError = false,
}) => {
  try {
    const doc = {
      user: userId,
      action,
      module,
      entityType,
      entityId,
      description,
      metadata,
      ipAddress,
    };

    if (session) {
      await AuditLog.create([doc], { session });
    } else {
      await AuditLog.create(doc);
    }
  } catch (error) {
    logger.error({ err: error, action, module }, "Failed to persist audit log");
    if (throwOnError) {
      throw error;
    }
  }
};

export const listAuditLogs = async ({
  module,
  action,
  userId,
  startDate,
  endDate,
  search,
  page = 1,
  limit = 25,
}) => {
  const filter = {};
  if (module) filter.module = module.toUpperCase();
  if (action) filter.action = action.toUpperCase();
  if (userId) filter.user = userId;

  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) {
      const parsedStart = new Date(startDate);
      if (!Number.isNaN(parsedStart.getTime())) {
        filter.createdAt.$gte = parsedStart;
      }
    }
    if (endDate) {
      const parsedEnd = new Date(endDate);
      if (!Number.isNaN(parsedEnd.getTime())) {
        // Include full day when date-only string YYYY-MM-DD is provided
        if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          parsedEnd.setUTCHours(23, 59, 59, 999);
        }
        filter.createdAt.$lte = parsedEnd;
      }
    }
    if (!Object.keys(filter.createdAt).length) {
      delete filter.createdAt;
    }
  }

  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { description: pattern },
      { action: pattern },
      { entityType: pattern },
    ];
  }

  const skip = (page - 1) * limit;

  const [logs, total] = await Promise.all([
    AuditLog.find(filter)
      .populate("user", "fullName email role")
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    AuditLog.countDocuments(filter),
  ]);

  return {
    logs: logs.map((log) => ({
      id: log._id.toString(),
      action: log.action,
      module: log.module,
      entityType: log.entityType,
      entityId: log.entityId?.toString?.() || null,
      description: log.description,
      metadata: log.metadata || {},
      ipAddress: log.ipAddress,
      createdAt: log.createdAt,
      actor: log.user
        ? {
            id: log.user._id.toString(),
            fullName: log.user.fullName,
            email: log.user.email,
            role: log.user.role,
          }
        : null,
    })),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};
