import { z } from "zod";
import {
  PAYMENT_METHODS,
  PAYMENT_METHOD_LIST,
  PAYMENT_VERIFICATION_STATUS_LIST,
} from "../constants/delivery.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

export const paymentIdParamSchema = z
  .object({
    paymentId: objectIdSchema("payment record ID"),
  })
  .strict();

export const submitPaymentSchema = z
  .object({
    paymentMethod: z.enum(PAYMENT_METHOD_LIST),
    amountPaise: z
      .number({
        invalid_type_error:
          "Payment amount (paise) must be a positive whole integer",
      })
      .int("Payment amount (paise) must be a positive whole integer")
      .min(1, "Payment amount must be at least 1 paisa (₹0.01)")
      .max(1_000_000_000, "Payment amount is too large"),
    transactionReference: z
      .union([z.string(), z.null()])
      .optional()
      .transform((val) => {
        if (val === undefined || val === null) return null;
        const trimmed = val.trim();
        return trimmed === "" ? null : trimmed;
      })
      .refine((val) => val === null || val.length <= 120, {
        message: "Transaction reference cannot exceed 120 characters",
      }),
    collectorNotes: z
      .string()
      .trim()
      .max(500, "Notes cannot exceed 500 characters")
      .optional()
      .default(""),
    adminDirectReason: z
      .string()
      .trim()
      .max(500, "Admin payment reason cannot exceed 500 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.paymentMethod === PAYMENT_METHODS.UPI) {
      if (
        !data.transactionReference ||
        data.transactionReference.trim().length < 3
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["transactionReference"],
          message:
            "UPI transaction reference (at least 3 characters) is mandatory for UPI payments",
        });
      }
    }
  });

export const verifyPaymentSchema = z
  .object({
    notes: z
      .string()
      .trim()
      .max(500, "Verification notes cannot exceed 500 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const rejectPaymentSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Rejection reason must be at least 3 characters")
      .max(500, "Rejection reason cannot exceed 500 characters"),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const listPaymentsQuerySchema = z
  .object({
    verificationStatus: z.enum(PAYMENT_VERIFICATION_STATUS_LIST).optional(),
    paymentMethod: z.enum(PAYMENT_METHOD_LIST).optional(),
    deliveryId: objectIdSchema("delivery ID").optional(),
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
