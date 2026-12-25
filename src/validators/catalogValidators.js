import { z } from "zod";
import {
  SKU_REGEX,
  STOCK_AVAILABILITY_LIST,
} from "../constants/catalog.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const nullablePositivePricePaiseSchema = z.union([
  z.null(),
  z
    .number({
      invalid_type_error:
        "Price per egg (paise) must be a whole positive integer",
    })
    .int("Price per egg (paise) must be a whole positive integer")
    .min(1, "Price per egg (paise) must be at least 1 paisa")
    .max(10_000_000, "Price per egg (paise) is too large"),
]);

const optionalSkuSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    const trimmed = val.trim().toUpperCase();
    return trimmed === "" ? null : trimmed;
  })
  .refine((val) => val === undefined || val === null || SKU_REGEX.test(val), {
    message:
      "SKU must be 2–40 characters of uppercase letters, digits, hyphens, or underscores",
  });

const nonNegativeIntSchema = (label) =>
  z.coerce
    .number()
    .int(`${label} must be a whole number`)
    .min(0, `${label} cannot be negative`)
    .max(100_000, `${label} is too large`);

const positiveIntSchema = (label, max = 1_000_000) =>
  z.coerce
    .number()
    .int(`${label} must be a whole number`)
    .min(1, `${label} must be at least 1`)
    .max(max, `${label} is too large`);

export const categoryIdParamSchema = z
  .object({
    id: objectIdSchema("category ID"),
  })
  .strict();

export const catalogItemIdParamSchema = z
  .object({
    id: objectIdSchema("catalog product ID"),
  })
  .strict();

export const shopkeeperCatalogItemParamSchema = z
  .object({
    itemId: objectIdSchema("catalog product ID"),
  })
  .strict();

export const shopOverrideShopParamSchema = z
  .object({
    shopId: objectIdSchema("shop ID"),
  })
  .strict();

export const shopOverrideParamsSchema = z
  .object({
    shopId: objectIdSchema("shop ID"),
    itemId: objectIdSchema("catalog product ID"),
  })
  .strict();

export const listCategoriesQuerySchema = z
  .object({
    isActive: z.enum(["true", "false"]).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const createCategorySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Category name must be at least 2 characters")
      .max(80, "Category name cannot exceed 80 characters"),
    eggTypeKey: z
      .string()
      .trim()
      .toLowerCase()
      .min(2, "Egg type key must be at least 2 characters")
      .max(60, "Egg type key cannot exceed 60 characters"),
    description: z
      .string()
      .trim()
      .max(500, "Description cannot exceed 500 characters")
      .optional()
      .default(""),
    displayOrder: nonNegativeIntSchema("Display order").optional().default(0),
    isActive: z.boolean().optional().default(true),
  })
  .strict();

export const updateCategorySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Category name must be at least 2 characters")
      .max(80, "Category name cannot exceed 80 characters")
      .optional(),
    eggTypeKey: z
      .string()
      .trim()
      .toLowerCase()
      .min(2, "Egg type key must be at least 2 characters")
      .max(60, "Egg type key cannot exceed 60 characters")
      .optional(),
    description: z
      .string()
      .trim()
      .max(500, "Description cannot exceed 500 characters")
      .optional(),
    displayOrder: nonNegativeIntSchema("Display order").optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const listAdminCatalogItemsQuerySchema = z
  .object({
    categoryId: objectIdSchema("category ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    isActive: z.enum(["true", "false"]).optional(),
    catalogVisible: z.enum(["true", "false"]).optional(),
    pricedOnly: z.enum(["true", "false"]).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const updateCatalogItemConfigSchema = z
  .object({
    category: z.union([objectIdSchema("category ID"), z.null()]).optional(),
    sku: optionalSkuSchema,
    catalogDescription: z
      .string()
      .trim()
      .max(500, "Catalog description cannot exceed 500 characters")
      .optional(),
    catalogVisible: z.boolean().optional(),
    isActive: z.boolean().optional(),
    allowedOrderUnits: z
      .array(z.enum(INVENTORY_UNIT_LIST))
      .min(1, "At least one allowed order unit is required")
      .max(INVENTORY_UNIT_LIST.length)
      .refine((arr) => new Set(arr).size === arr.length, {
        message: "Allowed order units must not contain duplicates",
      })
      .optional(),
    minOrderQuantity: positiveIntSchema("Minimum order quantity").optional(),
    minOrderUnit: z.enum(INVENTORY_UNIT_LIST).optional(),
    maxOrderBaseEggs: z
      .union([
        z.null(),
        z
          .number({
            invalid_type_error:
              "Maximum order base eggs must be null or a positive whole number",
          })
          .int("Maximum order base eggs must be a whole number")
          .min(1, "Maximum order base eggs must be at least 1")
          .max(10_000_000, "Maximum order base eggs is too large"),
      ])
      .optional(),
    displayOrder: nonNegativeIntSchema("Display order").optional(),
  })
  .strict();

export const updateCatalogPriceSchema = z
  .object({
    pricePerEggPaise: nullablePositivePricePaiseSchema,
    changeReason: z
      .string()
      .trim()
      .min(3, "Price change reason must be at least 3 characters")
      .max(500, "Price change reason cannot exceed 500 characters"),
  })
  .strict();

export const listPriceHistoryQuerySchema = z
  .object({
    shopId: objectIdSchema("shop ID").optional(),
    globalOnly: z.enum(["true", "false"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const upsertShopCatalogOverrideSchema = z
  .object({
    isVisible: z.boolean().optional().default(true),
    contractPricePerEggPaise: nullablePositivePricePaiseSchema.optional(),
    changeReason: z
      .string()
      .trim()
      .max(500, "Price change reason cannot exceed 500 characters")
      .optional()
      .default(""),
    notes: z
      .string()
      .trim()
      .max(500, "Notes cannot exceed 500 characters")
      .optional()
      .default(""),
  })
  .strict();

export const deleteShopCatalogOverrideSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters")
      .optional()
      .default("Removed shop catalog override"),
  })
  .strict();

export const shopkeeperCatalogQuerySchema = z
  .object({
    categoryId: objectIdSchema("category ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    availability: z
      .enum([...STOCK_AVAILABILITY_LIST, "ORDERABLE"])
      .optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
