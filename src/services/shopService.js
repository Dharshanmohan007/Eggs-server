import crypto from "node:crypto";
import { getPrimaryFrontendUrl } from "../config/env.js";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import AuditLog from "../models/AuditLog.js";
import RefreshToken from "../models/RefreshToken.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import { generateOpaqueToken, hashToken } from "../utils/tokens.js";
import { recordAuditLog } from "./auditService.js";
import { serializeUser } from "./authService.js";
import { runTransaction } from "./inventoryService.js";
import { createNotification } from "./notificationService.js";

const ACTIVATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const OWNER_PUBLIC_FIELDS =
  "fullName email phone accountStatus approvalStatus activationPending activatedAt mustChangePassword lastLoginAt";

const serializeOwnerUser = (owner) => {
  if (!owner) return null;
  if (typeof owner === "object" && owner._id) {
    return {
      id: owner._id.toString(),
      fullName: owner.fullName,
      email: owner.email,
      phone: owner.phone,
      accountStatus: owner.accountStatus,
      approvalStatus: owner.approvalStatus,
      activationPending: Boolean(owner.activationPending),
      activatedAt: owner.activatedAt || null,
      mustChangePassword: Boolean(owner.mustChangePassword),
      lastLoginAt: owner.lastLoginAt || null,
    };
  }
  return owner.toString?.() || null;
};

const buildActivationSetup = (rawToken, expiresAt) => {
  const activationPath = `/activate-account?token=${rawToken}`;
  const activationUrl = `${getPrimaryFrontendUrl()}${activationPath}`;
  return {
    activationPath,
    activationUrl,
    expiresAt,
    ttlHours: 24,
  };
};

export const serializeShop = (shop) => ({
  id: shop._id.toString(),
  shopName: shop.shopName,
  ownerName: shop.ownerName,
  phone: shop.phone,
  alternatePhone: shop.alternatePhone,
  email: shop.email,
  address: shop.address,
  area: shop.area,
  city: shop.city,
  state: shop.state,
  pincode: shop.pincode,
  latitude: shop.latitude,
  longitude: shop.longitude,
  status: shop.status,
  ownerUser: serializeOwnerUser(shop.ownerUser),
  notes: shop.notes,
  deactivatedAt: shop.deactivatedAt,
  deactivationReason: shop.deactivationReason,
  createdAt: shop.createdAt,
  updatedAt: shop.updatedAt,
});

export const listShops = async ({ status, city, search, page = 1, limit = 20 }) => {
  const filter = {};
  if (status) filter.status = status;
  if (city) filter.city = new RegExp(`^${escapeRegex(city)}$`, "i");

  if (search) {
    const safePattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { shopName: safePattern },
      { ownerName: safePattern },
      { phone: safePattern },
      { area: safePattern },
      { city: safePattern },
      { pincode: safePattern },
    ];
  }

  const skip = (page - 1) * limit;

  const [shops, total] = await Promise.all([
    Shop.find(filter)
      .populate("ownerUser", OWNER_PUBLIC_FIELDS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Shop.countDocuments(filter),
  ]);

  return {
    shops: shops.map(serializeShop),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const createShop = async ({ payload, actingUser, ipAddress = null }) => {
  const duplicate = await Shop.findOne({ phone: payload.phone })
    .select("_id status")
    .lean();

  if (duplicate) {
    throw AppError.conflict(
      "A shop with this primary phone number already exists",
      "DUPLICATE_SHOP_PHONE",
      [{ field: "phone", message: "Primary phone number is already registered" }]
    );
  }

  const shop = await Shop.create({
    ...payload,
    status: SHOP_STATUSES.ACTIVE,
    createdBy: actingUser._id,
    updatedBy: actingUser._id,
  });

  await recordAuditLog({
    userId: actingUser._id,
    action: "SHOP_CREATED",
    module: "SHOPS",
    entityType: "Shop",
    entityId: shop._id,
    description: `Registered shop "${shop.shopName}" in ${shop.city}`,
    metadata: { phone: shop.phone, city: shop.city },
    ipAddress,
  });

  return serializeShop(shop);
};

export const getShopById = async ({ shopId }) => {
  const shop = await Shop.findById(shopId).populate(
    "ownerUser",
    OWNER_PUBLIC_FIELDS
  );
  if (!shop) {
    throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
  }

  const auditLogs = await AuditLog.find({
    entityType: "Shop",
    entityId: shop._id,
  })
    .populate("user", "fullName email role")
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  return {
    shop: serializeShop(shop),
    auditLogs: auditLogs.map((log) => ({
      id: log._id.toString(),
      action: log.action,
      description: log.description,
      createdAt: log.createdAt,
      actor: log.user
        ? {
            id: log.user._id.toString(),
            fullName: log.user.fullName,
            email: log.user.email,
          }
        : null,
    })),
  };
};

export const updateShop = async ({
  shopId,
  payload,
  actingUser,
  ipAddress = null,
}) => {
  const shop = await Shop.findById(shopId);
  if (!shop) {
    throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
  }

  if (payload.phone && payload.phone !== shop.phone) {
    const duplicate = await Shop.findOne({
      phone: payload.phone,
      _id: { $ne: shop._id },
    })
      .select("_id")
      .lean();

    if (duplicate) {
      throw AppError.conflict(
        "Another shop already uses this primary phone number",
        "DUPLICATE_SHOP_PHONE",
        [{ field: "phone", message: "Primary phone number is already registered" }]
      );
    }
  }

  const nextLat =
    payload.latitude !== undefined ? payload.latitude : shop.latitude;
  const nextLng =
    payload.longitude !== undefined ? payload.longitude : shop.longitude;

  if ((nextLat === null) !== (nextLng === null)) {
    throw AppError.badRequest(
      "Both latitude and longitude must be provided or cleared together",
      "INVALID_COORDINATES"
    );
  }

  Object.assign(shop, payload, { updatedBy: actingUser._id });
  await shop.save();

  const populated = await Shop.findById(shop._id).populate(
    "ownerUser",
    OWNER_PUBLIC_FIELDS
  );

  await recordAuditLog({
    userId: actingUser._id,
    action: "SHOP_UPDATED",
    module: "SHOPS",
    entityType: "Shop",
    entityId: shop._id,
    description: `Updated shop "${shop.shopName}"`,
    metadata: { updatedFields: Object.keys(payload) },
    ipAddress,
  });

  return serializeShop(populated);
};

export const updateShopStatus = async ({
  shopId,
  status,
  reason = null,
  actingUser,
  ipAddress = null,
}) => {
  const shop = await Shop.findById(shopId);
  if (!shop) {
    throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
  }

  if (shop.status === status) {
    const populatedSame = await Shop.findById(shop._id).populate(
      "ownerUser",
      OWNER_PUBLIC_FIELDS
    );
    return serializeShop(populatedSame);
  }

  shop.status = status;
  shop.updatedBy = actingUser._id;

  if (status === SHOP_STATUSES.INACTIVE) {
    shop.deactivatedAt = new Date();
    shop.deactivatedBy = actingUser._id;
    shop.deactivationReason = reason || null;
  } else {
    shop.deactivatedAt = null;
    shop.deactivatedBy = null;
    shop.deactivationReason = null;
  }

  await shop.save();

  const populated = await Shop.findById(shop._id).populate(
    "ownerUser",
    OWNER_PUBLIC_FIELDS
  );

  await recordAuditLog({
    userId: actingUser._id,
    action:
      status === SHOP_STATUSES.ACTIVE ? "SHOP_ACTIVATED" : "SHOP_DEACTIVATED",
    module: "SHOPS",
    entityType: "Shop",
    entityId: shop._id,
    description: `${
      status === SHOP_STATUSES.ACTIVE ? "Activated" : "Deactivated"
    } shop "${shop.shopName}"`,
    metadata: { status, reason: reason || null },
    ipAddress,
  });

  return serializeShop(populated);
};

export const provisionShopkeeperForShop = async ({
  shopId,
  payload,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  try {
    return await runTransaction(async (session) => {
      const shop = await Shop.findById(shopId).session(session);
      if (!shop) {
        throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
      }

      if (shop.status !== SHOP_STATUSES.ACTIVE) {
        throw AppError.badRequest(
          "Shopkeeper accounts can only be provisioned and linked to an ACTIVE shop",
          "INACTIVE_SHOP"
        );
      }

      if (shop.ownerUser) {
        throw AppError.conflict(
          "This shop already has a linked shopkeeper account",
          "SHOP_ALREADY_HAS_OWNER"
        );
      }

      const duplicateUser = await User.findOne({
        $or: [{ email: payload.email }, { phone: payload.phone }],
      })
        .session(session)
        .select("_id")
        .lean();

      if (duplicateUser) {
        throw AppError.conflict(
          "An account with this email or phone number already exists",
          "DUPLICATE_USER"
        );
      }

      const now = new Date();
      const internalRandomPassword = crypto.randomBytes(48).toString("hex");
      const rawActivationToken = generateOpaqueToken(32);
      const activationTokenHash = hashToken(rawActivationToken);
      const activationExpiresAt = new Date(
        now.getTime() + ACTIVATION_TOKEN_TTL_MS
      );

      const [createdUser] = await User.create(
        [
          {
            fullName: payload.fullName,
            email: payload.email,
            phone: payload.phone,
            password: internalRandomPassword,
            role: ROLES.SHOPKEEPER,
            accountStatus: ACCOUNT_STATUSES.ACTIVE,
            approvalStatus: APPROVAL_STATUSES.APPROVED,
            approvedBy: actingUser._id,
            approvedAt: now,
            availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
            linkedShop: shop._id,
            activationPending: true,
            activatedAt: null,
            activationTokenHash,
            activationTokenExpiresAt: activationExpiresAt,
            address: payload.address ? payload.address.trim() : null,
            mustChangePassword: true,
          },
        ],
        { session }
      );

      const claimedShop = await Shop.findOneAndUpdate(
        {
          _id: shop._id,
          status: SHOP_STATUSES.ACTIVE,
          ownerUser: null,
          __v: shop.__v,
        },
        {
          $set: {
            ownerUser: createdUser._id,
            updatedBy: actingUser._id,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      ).populate("ownerUser", OWNER_PUBLIC_FIELDS);

      if (!claimedShop) {
        throw AppError.conflict(
          "Shop ownership or status changed concurrently. Please refresh and retry.",
          "CONCURRENT_SHOP_LINK_CONFLICT"
        );
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, createdUser, claimedShop });
      }

      await createNotification({
        recipient: createdUser._id,
        title: `Shopkeeper Portal Linked: ${shop.shopName}`,
        message: `Your Green Valley Eggs shopkeeper account has been linked to "${shop.shopName}". Complete activation via your setup link before signing in.`,
        type: NOTIFICATION_TYPES.SHOPKEEPER_ACCOUNT_LINKED,
        relatedEntityType: "Shop",
        relatedEntityId: shop._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "SHOPKEEPER_PROVISIONED_AND_LINKED",
        module: "SHOPS",
        entityType: "Shop",
        entityId: shop._id,
        description: `Provisioned and linked SHOPKEEPER (${createdUser.email}) to shop "${shop.shopName}"`,
        metadata: {
          shopId: shop._id,
          shopkeeperUserId: createdUser._id,
          activationExpiresAt,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      return {
        shop: serializeShop(claimedShop),
        user: serializeUser(createdUser),
        activationSetup: buildActivationSetup(
          rawActivationToken,
          activationExpiresAt
        ),
      };
    });
  } catch (error) {
    if (error?.code === 11000) {
      if (error?.keyPattern?.ownerUser || error?.keyPattern?.linkedShop) {
        throw AppError.conflict(
          "This shop already has a linked shopkeeper account",
          "SHOP_ALREADY_HAS_OWNER"
        );
      }
      if (error?.keyPattern?.email || error?.keyPattern?.phone) {
        throw AppError.conflict(
          "An account with this email or phone number already exists",
          "DUPLICATE_USER"
        );
      }
    }
    throw error;
  }
};

export const reissueShopkeeperActivation = async ({
  shopId,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const shop = await Shop.findById(shopId).session(session);
    if (!shop) {
      throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
    }

    if (!shop.ownerUser) {
      throw AppError.conflict(
        "This shop does not currently have a linked shopkeeper account",
        "SHOP_NOT_LINKED"
      );
    }

    const user = await User.findById(shop.ownerUser).session(session);
    if (
      !user ||
      user.role !== ROLES.SHOPKEEPER ||
      !user.linkedShop ||
      user.linkedShop.toString() !== shop._id.toString()
    ) {
      throw AppError.conflict(
        "Shopkeeper linkage for this shop is invalid",
        "SHOP_OWNERSHIP_MISMATCH"
      );
    }

    if (user.accountStatus !== ACCOUNT_STATUSES.ACTIVE) {
      throw AppError.conflict(
        "Cannot reissue activation for a suspended or inactive shopkeeper account",
        "SHOPKEEPER_NOT_ACTIVE"
      );
    }

    if (!user.activationPending) {
      throw AppError.conflict(
        "This shopkeeper account is already activated; use password reset if needed.",
        "ALREADY_ACTIVATED"
      );
    }

    const now = new Date();
    const rawActivationToken = generateOpaqueToken(32);
    const activationTokenHash = hashToken(rawActivationToken);
    const activationExpiresAt = new Date(
      now.getTime() + ACTIVATION_TOKEN_TTL_MS
    );

    const updatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        activationPending: true,
        accountStatus: ACCOUNT_STATUSES.ACTIVE,
        __v: user.__v,
      },
      {
        $set: {
          activationTokenHash,
          activationTokenExpiresAt: activationExpiresAt,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedUser) {
      throw AppError.conflict(
        "Shopkeeper activation state changed concurrently. Please refresh and retry.",
        "CONCURRENT_ACTIVATION_CONFLICT"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedUser, shop });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "SHOPKEEPER_ACTIVATION_REISSUED",
      module: "SHOPS",
      entityType: "Shop",
      entityId: shop._id,
      description: `Reissued one-time activation link for shopkeeper (${user.email}) on shop "${shop.shopName}"`,
      metadata: {
        shopId: shop._id,
        shopkeeperUserId: user._id,
        activationExpiresAt,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return {
      user: serializeUser(updatedUser),
      activationSetup: buildActivationSetup(
        rawActivationToken,
        activationExpiresAt
      ),
    };
  });
};

export const unlinkShopkeeperFromShop = async ({
  shopId,
  reason,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const shop = await Shop.findById(shopId).session(session);
    if (!shop) {
      throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
    }

    if (!shop.ownerUser) {
      throw AppError.conflict(
        "This shop does not have a linked shopkeeper account",
        "SHOP_NOT_LINKED"
      );
    }

    const user = await User.findById(shop.ownerUser).session(session);
    if (!user) {
      throw AppError.notFound(
        "Linked shopkeeper account was not found",
        "USER_NOT_FOUND"
      );
    }

    const now = new Date();
    const cleanedReason = reason.trim();

    const updatedShop = await Shop.findOneAndUpdate(
      {
        _id: shop._id,
        ownerUser: user._id,
        __v: shop.__v,
      },
      {
        $set: {
          ownerUser: null,
          updatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedShop) {
      throw AppError.conflict(
        "Shop ownership changed concurrently. Please refresh and retry.",
        "CONCURRENT_SHOP_LINK_CONFLICT"
      );
    }

    const updatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        linkedShop: shop._id,
        __v: user.__v,
      },
      {
        $set: {
          linkedShop: null,
          accountStatus: ACCOUNT_STATUSES.SUSPENDED,
          suspendedBy: actingUser._id,
          suspendedAt: now,
          suspensionReason: `Unlinked from shop: ${cleanedReason}`,
          activationPending: false,
          activationTokenHash: null,
          activationTokenExpiresAt: null,
        },
        $inc: { tokenVersion: 1, __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedUser) {
      throw AppError.conflict(
        "Shopkeeper account changed concurrently. Please refresh and retry.",
        "CONCURRENT_USER_MODIFICATION"
      );
    }

    await RefreshToken.updateMany(
      { user: user._id, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: "SHOP_UNLINKED" } },
      { session }
    );

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedShop, updatedUser });
    }

    await createNotification({
      recipient: user._id,
      title: `Shopkeeper Access Unlinked: ${shop.shopName}`,
      message: `Your shopkeeper access for "${shop.shopName}" has been unlinked and suspended (${cleanedReason}).`,
      type: NOTIFICATION_TYPES.SHOPKEEPER_ACCOUNT_UNLINKED,
      relatedEntityType: "Shop",
      relatedEntityId: shop._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "SHOPKEEPER_UNLINKED",
      module: "SHOPS",
      entityType: "Shop",
      entityId: shop._id,
      description: `Unlinked and suspended shopkeeper (${user.email}) from shop "${shop.shopName}"`,
      metadata: {
        shopId: shop._id,
        unlinkedUserId: user._id,
        reason: cleanedReason,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return {
      shop: serializeShop(updatedShop),
      unlinkedUser: serializeUser(updatedUser),
    };
  });
};
