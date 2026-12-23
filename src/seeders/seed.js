import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import connectDatabase, { disconnectDatabase } from "../config/db.js";
import "../config/env.js";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} from "../constants/auth.js";
import AuditLog from "../models/AuditLog.js";
import User, { normalizePhone } from "../models/User.js";
import logger from "../utils/logger.js";

const seedEnvSchema = z.object({
  SEED_SUPER_ADMIN_NAME: z.string().trim().min(2),
  SEED_SUPER_ADMIN_EMAIL: z.string().trim().toLowerCase().email(),
  SEED_SUPER_ADMIN_PHONE: z
    .string()
    .trim()
    .transform((v) => normalizePhone(v))
    .refine((v) => /^\+?[0-9]{7,15}$/.test(v), "Invalid SEED_SUPER_ADMIN_PHONE"),
  SEED_SUPER_ADMIN_PASSWORD: z
    .string()
    .min(12, "SEED_SUPER_ADMIN_PASSWORD must be at least 12 characters")
    .refine(
      (v) => !v.startsWith("CHANGE_ME"),
      "Replace placeholder SEED_SUPER_ADMIN_PASSWORD before seeding"
    ),
  SEED_DELIVERY_NAME: z.string().trim().min(2),
  SEED_DELIVERY_EMAIL: z.string().trim().toLowerCase().email(),
  SEED_DELIVERY_PHONE: z
    .string()
    .trim()
    .transform((v) => normalizePhone(v))
    .refine((v) => /^\+?[0-9]{7,15}$/.test(v), "Invalid SEED_DELIVERY_PHONE"),
  SEED_DELIVERY_PASSWORD: z
    .string()
    .min(12, "SEED_DELIVERY_PASSWORD must be at least 12 characters")
    .refine(
      (v) => !v.startsWith("CHANGE_ME"),
      "Replace placeholder SEED_DELIVERY_PASSWORD before seeding"
    ),
});

const ensureSeedUser = async ({
  fullName,
  email,
  phone,
  password,
  role,
  availabilityStatus,
}) => {
  const existing = await User.findOne({
    $or: [{ email }, { phone }],
  })
    .select("_id email role")
    .lean();

  if (existing) {
    return {
      status: "already_exists",
      email: existing.email,
      role: existing.role,
    };
  }

  const created = await User.create({
    fullName,
    email,
    phone,
    password,
    role,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus,
    approvedAt: new Date(),
    mustChangePassword: true,
    isSeededAccount: true,
  });

  await AuditLog.create({
    user: created._id,
    action: "SEED_ACCOUNT_CREATED",
    module: "SEEDER",
    entityType: "User",
    entityId: created._id,
    description: `Idempotent seed created ${created.role} account (${created.email})`,
    metadata: { role: created.role },
  });

  return {
    status: "created",
    email: created.email,
    role: created.role,
  };
};

/**
 * Idempotently creates the initial SUPER_ADMIN and approved DELIVERY_PERSONNEL accounts.
 * Never overwrites existing users or passwords and never logs secrets.
 */
export const seedInitialAccounts = async (rawEnv = process.env) => {
  const parsed = seedEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid seed environment variables: ${issues}`);
  }

  const config = parsed.data;

  const superAdminResult = await ensureSeedUser({
    fullName: config.SEED_SUPER_ADMIN_NAME,
    email: config.SEED_SUPER_ADMIN_EMAIL,
    phone: config.SEED_SUPER_ADMIN_PHONE,
    password: config.SEED_SUPER_ADMIN_PASSWORD,
    role: ROLES.SUPER_ADMIN,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
  });

  const deliveryResult = await ensureSeedUser({
    fullName: config.SEED_DELIVERY_NAME,
    email: config.SEED_DELIVERY_EMAIL,
    phone: config.SEED_DELIVERY_PHONE,
    password: config.SEED_DELIVERY_PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
  });

  return [superAdminResult, deliveryResult];
};

const isDirectExecution = () => {
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return currentFile === invokedFile;
};

if (isDirectExecution()) {
  (async () => {
    try {
      await connectDatabase();
      const results = await seedInitialAccounts(process.env);
      for (const entry of results) {
        logger.info(
          { email: entry.email, role: entry.role, status: entry.status },
          "Seed account processed"
        );
      }
      await disconnectDatabase();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "Database seeding failed");
      await disconnectDatabase();
      process.exit(1);
    }
  })();
}
