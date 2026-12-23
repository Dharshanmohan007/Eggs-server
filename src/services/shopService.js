import AuditLog from "../models/AuditLog.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";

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
    Shop.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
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
  const shop = await Shop.findById(shopId);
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

  return serializeShop(shop);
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
    return serializeShop(shop);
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

  return serializeShop(shop);
};
