import { z } from "zod";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} from "../constants/auth.js";
import {
  emailSchema,
  fullNameSchema,
  passwordSchema,
  phoneSchema,
} from "./authValidators.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const userIdParamSchema = z.object({
  id: z.string().regex(objectIdRegex, "Invalid user identifier"),
});

export const createUserByAdminSchema = z
  .object({
    role: z
      .enum([ROLES.DELIVERY_PERSONNEL, ROLES.ADMIN])
      .default(ROLES.DELIVERY_PERSONNEL),
    fullName: fullNameSchema,
    email: emailSchema,
    phone: phoneSchema,
    password: passwordSchema,
    address: z
      .string()
      .trim()
      .max(300, "Address cannot exceed 300 characters")
      .optional()
      .or(z.literal("")),
    mustChangePassword: z.boolean().optional().default(true),
  })
  .strict();

export const listUsersQuerySchema = z.object({
  role: z.enum(Object.values(ROLES)).optional(),
  accountStatus: z.enum(Object.values(ACCOUNT_STATUSES)).optional(),
  approvalStatus: z.enum(Object.values(APPROVAL_STATUSES)).optional(),
  availabilityStatus: z.enum(Object.values(DELIVERY_AVAILABILITY)).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const reasonBodySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters"),
  })
  .strict();

export const reactivateBodySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .max(500, "Reason cannot exceed 500 characters")
      .optional()
      .default(""),
  })
  .strict();
