import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const listAuditLogsQuerySchema = z.object({
  module: z.string().trim().max(60).optional(),
  action: z.string().trim().max(80).optional(),
  userId: z
    .string()
    .regex(objectIdRegex, "Invalid user identifier")
    .optional(),
  startDate: z.string().trim().optional(),
  endDate: z.string().trim().optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
