import { ACCOUNT_STATUSES, ROLES } from "../constants/auth.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import logger from "../utils/logger.js";

export const serializeNotification = (doc) => ({
  id: doc._id.toString(),
  recipient: doc.recipient?.toString?.() || doc.recipient,
  title: doc.title,
  message: doc.message,
  type: doc.type,
  relatedEntityType: doc.relatedEntityType,
  relatedEntityId: doc.relatedEntityId?.toString?.() || null,
  isRead: Boolean(doc.isRead),
  readAt: doc.readAt,
  createdAt: doc.createdAt,
});

export const createNotification = async ({
  recipient,
  title,
  message,
  type,
  relatedEntityType = null,
  relatedEntityId = null,
  session = null,
  throwOnError = false,
}) => {
  try {
    const docs = await Notification.create(
      [
        {
          recipient,
          title,
          message,
          type,
          relatedEntityType,
          relatedEntityId,
        },
      ],
      session ? { session } : undefined
    );
    return docs[0] || null;
  } catch (error) {
    logger.error(
      { err: error, recipient, type },
      "Failed to create notification"
    );
    if (throwOnError) {
      throw error;
    }
    return null;
  }
};

export const notifyActiveAdmins = async ({
  title,
  message,
  type,
  relatedEntityType = null,
  relatedEntityId = null,
  superAdminsOnly = false,
  session = null,
  throwOnError = false,
}) => {
  try {
    const targetRoles = superAdminsOnly
      ? [ROLES.SUPER_ADMIN]
      : [ROLES.SUPER_ADMIN, ROLES.ADMIN];

    const adminsQuery = User.find({
      role: { $in: targetRoles },
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
    })
      .select("_id")
      .lean();

    if (session) {
      adminsQuery.session(session);
    }

    const admins = await adminsQuery;
    if (!admins.length) return [];

    const docs = admins.map((admin) => ({
      recipient: admin._id,
      title,
      message,
      type,
      relatedEntityType,
      relatedEntityId,
    }));

    return await Notification.insertMany(
      docs,
      session ? { session } : undefined
    );
  } catch (error) {
    logger.error(
      { err: error, type, superAdminsOnly },
      "Failed to notify administrators"
    );
    if (throwOnError) {
      throw error;
    }
    return [];
  }
};

export const listRecipientNotifications = async ({
  recipientId,
  isRead,
  page = 1,
  limit = 20,
}) => {
  const filter = { recipient: recipientId };
  if (isRead === "true") filter.isRead = true;
  if (isRead === "false") filter.isRead = false;

  const skip = (page - 1) * limit;

  const [rows, total, unreadCount] = await Promise.all([
    Notification.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ recipient: recipientId, isRead: false }),
  ]);

  return {
    notifications: rows.map(serializeNotification),
    unreadCount,
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const markNotificationAsRead = async ({
  notificationId,
  recipientId,
}) => {
  const updated = await Notification.findOneAndUpdate(
    { _id: notificationId, recipient: recipientId },
    { $set: { isRead: true, readAt: new Date() } },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    throw AppError.notFound("Notification not found", "NOTIFICATION_NOT_FOUND");
  }

  return serializeNotification(updated);
};

export const markAllNotificationsAsRead = async ({ recipientId }) => {
  const result = await Notification.updateMany(
    { recipient: recipientId, isRead: false },
    { $set: { isRead: true, readAt: new Date() } }
  );

  return {
    modifiedCount: result.modifiedCount || 0,
  };
};
