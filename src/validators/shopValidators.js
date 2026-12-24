import { z } from "zod";
import { SHOP_STATUSES } from "../models/Shop.js";
import { normalizePhone } from "../models/User.js";
import { emailSchema, fullNameSchema, phoneSchema } from "./authValidators.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

const phoneRequiredSchema = z
  .string()
  .trim()
  .transform((val) => normalizePhone(val))
  .refine((val) => /^\+?[0-9]{7,15}$/.test(val), {
    message: "Phone number must contain 7 to 15 digits with optional leading +",
  });

const optionalPhoneSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((val) => {
    if (val === undefined || val === null) return null;
    const trimmed = normalizePhone(val);
    return trimmed === "" ? null : trimmed;
  })
  .refine((val) => val === null || /^\+?[0-9]{7,15}$/.test(val), {
    message:
      "Alternate phone must contain 7 to 15 digits with optional leading +",
  });

const optionalEmailSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((val) => {
    if (val === undefined || val === null) return null;
    const trimmed = val.trim().toLowerCase();
    return trimmed === "" ? null : trimmed;
  })
  .refine((val) => val === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val), {
    message: "Invalid email address",
  });

const optionalText = (maxLen) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === null) return null;
      const trimmed = val.trim();
      return trimmed === "" ? null : trimmed;
    })
    .refine((val) => val === null || val.length <= maxLen, {
      message: `Cannot exceed ${maxLen} characters`,
    });

const optionalNumberInRange = (min, max, label) =>
  z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === null) return null;
      if (typeof val === "string" && val.trim() === "") return null;
      return Number(val);
    })
    .refine(
      (val) => val === null || (Number.isFinite(val) && val >= min && val <= max),
      { message: `${label} must be a number between ${min} and ${max}` }
    );

const shopBaseObject = z.object({
  shopName: z
    .string()
    .trim()
    .min(2, "Shop name must be at least 2 characters")
    .max(150, "Shop name cannot exceed 150 characters"),
  ownerName: z
    .string()
    .trim()
    .min(2, "Owner name must be at least 2 characters")
    .max(120, "Owner name cannot exceed 120 characters"),
  phone: phoneRequiredSchema,
  alternatePhone: optionalPhoneSchema,
  email: optionalEmailSchema,
  address: z
    .string()
    .trim()
    .min(4, "Address must be at least 4 characters")
    .max(300, "Address cannot exceed 300 characters"),
  area: optionalText(120),
  city: z
    .string()
    .trim()
    .min(2, "City must be at least 2 characters")
    .max(100, "City cannot exceed 100 characters"),
  state: optionalText(100),
  pincode: optionalText(12),
  latitude: optionalNumberInRange(-90, 90, "Latitude"),
  longitude: optionalNumberInRange(-180, 180, "Longitude"),
  notes: optionalText(500),
});

const validateCoordinatePair = (data, ctx) => {
  const hasLat = data.latitude !== null && data.latitude !== undefined;
  const hasLng = data.longitude !== null && data.longitude !== undefined;
  if (hasLat !== hasLng) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasLat ? "longitude" : "latitude"],
      message: "Both latitude and longitude must be provided together",
    });
  }
};

export const createShopSchema = shopBaseObject
  .strict()
  .superRefine(validateCoordinatePair);

export const updateShopSchema = shopBaseObject
  .partial()
  .strict()
  .superRefine(validateCoordinatePair);

export const updateShopStatusSchema = z
  .object({
    status: z.enum(Object.values(SHOP_STATUSES)),
    reason: optionalText(500),
  })
  .strict();

export const shopIdParamSchema = z.object({
  id: z.string().regex(objectIdRegex, "Invalid shop identifier"),
});

export const listShopsQuerySchema = z.object({
  status: z.enum(Object.values(SHOP_STATUSES)).optional(),
  city: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const provisionShopkeeperSchema = z
  .object({
    fullName: fullNameSchema,
    email: emailSchema,
    phone: phoneSchema,
    address: z
      .string()
      .trim()
      .max(300, "Address cannot exceed 300 characters")
      .optional()
      .or(z.literal("")),
  })
  .strict();

export const unlinkShopkeeperSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters"),
  })
  .strict();
