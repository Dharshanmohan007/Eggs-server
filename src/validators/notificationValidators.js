import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const notificationIdParamSchema = z.object({
  id: z.string().regex(objectIdRegex, "Invalid notification identifier"),
});

export const listNotificationsQuerySchema = z.object({
  isRead: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
