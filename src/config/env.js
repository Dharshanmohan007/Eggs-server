import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    MONGODB_URI: z.string().trim().optional().default(""),
    FRONTEND_URL: z
      .string()
      .trim()
      .default("http://localhost:5173")
      .refine((val) => {
        const items = val
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        return (
          items.length > 0 &&
          items.every((item) => {
            try {
              new URL(item);
              return true;
            } catch {
              return false;
            }
          })
        );
      }, "FRONTEND_URL must contain valid URL(s)"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .optional(),
    JWT_ACCESS_SECRET: z.string().trim().optional().default(""),
    JWT_REFRESH_SECRET: z.string().trim().optional().default(""),
    JWT_ACCESS_EXPIRES_IN: z.string().trim().default("15m"),
    JWT_REFRESH_EXPIRES_IN: z.string().trim().default("7d"),
    JWT_REFRESH_REMEMBER_EXPIRES_IN: z.string().trim().default("30d"),
    COOKIE_SECURE: z.enum(["true", "false"]).optional(),
    COOKIE_SAME_SITE: z.enum(["lax", "strict", "none"]).optional(),
    SEED_SUPER_ADMIN_NAME: z.string().trim().optional(),
    SEED_SUPER_ADMIN_EMAIL: z.string().trim().optional(),
    SEED_SUPER_ADMIN_PHONE: z.string().trim().optional(),
    SEED_SUPER_ADMIN_PASSWORD: z.string().optional(),
    SEED_DELIVERY_NAME: z.string().trim().optional(),
    SEED_DELIVERY_EMAIL: z.string().trim().optional(),
    SEED_DELIVERY_PHONE: z.string().trim().optional(),
    SEED_DELIVERY_PASSWORD: z.string().optional(),
    ASSIGNMENT_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
    ENABLE_ASSIGNMENT_EXPIRY_WORKER: z
      .enum(["true", "false"])
      .optional()
      .default("false"),
    CLOUDINARY_CLOUD_NAME: z.string().trim().optional(),
    CLOUDINARY_API_KEY: z.string().trim().optional(),
    CLOUDINARY_API_SECRET: z.string().trim().optional(),
    CLOUDINARY_FOLDER: z
      .string()
      .trim()
      .min(1)
      .optional()
      .default("green-valley-eggs"),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== "test" && !data.MONGODB_URI) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MONGODB_URI"],
        message: "MONGODB_URI is required outside test environments",
      });
    }

    if (data.NODE_ENV !== "test") {
      if (!data.JWT_ACCESS_SECRET || data.JWT_ACCESS_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["JWT_ACCESS_SECRET"],
          message:
            "JWT_ACCESS_SECRET must be at least 32 characters outside test environments",
        });
      }
      if (!data.JWT_REFRESH_SECRET || data.JWT_REFRESH_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["JWT_REFRESH_SECRET"],
          message:
            "JWT_REFRESH_SECRET must be at least 32 characters outside test environments",
        });
      }
      if (
        data.JWT_ACCESS_SECRET &&
        data.JWT_REFRESH_SECRET &&
        data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["JWT_REFRESH_SECRET"],
          message: "JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET",
        });
      }
      if (data.COOKIE_SAME_SITE === "none" && data.COOKIE_SECURE === "false") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["COOKIE_SECURE"],
          message: "COOKIE_SECURE cannot be false when COOKIE_SAME_SITE is none",
        });
      }
    }
  });

export const getAllowedOrigins = (frontendUrl = env.FRONTEND_URL) =>
  String(frontendUrl || "")
    .split(",")
    .map((origin) => {
      const trimmed = origin.trim().replace(/\/+$/, "");
      if (!trimmed) return "";
      try {
        return new URL(trimmed).origin;
      } catch {
        return trimmed;
      }
    })
    .filter(Boolean);

export const getPrimaryFrontendUrl = (frontendUrl = env.FRONTEND_URL) =>
  getAllowedOrigins(frontendUrl)[0] || "http://localhost:5173";

/**
 * Validates raw environment variables against the application schema.
 * Throws an explicit Error listing invalid fields when validation fails.
 */
export const validateEnv = (rawEnv = process.env) => {
  const parsed = envSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return parsed.data;
};

const env = validateEnv(process.env);

export default env;
