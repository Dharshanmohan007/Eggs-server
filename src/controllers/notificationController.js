import {
  listRecipientNotifications,
  markAllNotificationsAsRead,
  markNotificationAsRead,
} from "../services/notificationService.js";
import { sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getNotifications = asyncHandler(async (req, res) => {
  const result = await listRecipientNotifications({
    recipientId: req.user._id,
    ...(req.validatedQuery || req.query),
  });

  return sendSuccess(res, {
    message: "Notifications retrieved successfully",
    data: result.notifications,
    meta: {
      unreadCount: result.unreadCount,
      pagination: result.pagination,
    },
  });
});

export const readNotification = asyncHandler(async (req, res) => {
  const notification = await markNotificationAsRead({
    notificationId: req.params.id,
    recipientId: req.user._id,
  });

  return sendSuccess(res, {
    message: "Notification marked as read",
    data: { notification },
  });
});

export const readAllNotifications = asyncHandler(async (req, res) => {
  const result = await markAllNotificationsAsRead({
    recipientId: req.user._id,
  });

  return sendSuccess(res, {
    message: "All notifications marked as read",
    data: result,
  });
});
