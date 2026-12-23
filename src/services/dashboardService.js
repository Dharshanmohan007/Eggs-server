import mongoose from "mongoose";
import {
  ACCOUNT_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} from "../constants/auth.js";
import AuditLog from "../models/AuditLog.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";

const getDeliveryPersonnelStats = async () => {
  const [counts] = await User.aggregate([
    { $match: { role: ROLES.DELIVERY_PERSONNEL } },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        active: {
          $sum: {
            $cond: [{ $eq: ["$accountStatus", ACCOUNT_STATUSES.ACTIVE] }, 1, 0],
          },
        },
        pendingApproval: {
          $sum: {
            $cond: [
              { $eq: ["$accountStatus", ACCOUNT_STATUSES.PENDING_APPROVAL] },
              1,
              0,
            ],
          },
        },
        suspended: {
          $sum: {
            $cond: [
              { $eq: ["$accountStatus", ACCOUNT_STATUSES.SUSPENDED] },
              1,
              0,
            ],
          },
        },
        available: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$accountStatus", ACCOUNT_STATUSES.ACTIVE] },
                  {
                    $eq: [
                      "$availabilityStatus",
                      DELIVERY_AVAILABILITY.AVAILABLE,
                    ],
                  },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);

  return {
    total: counts?.total || 0,
    active: counts?.active || 0,
    pendingApproval: counts?.pendingApproval || 0,
    suspended: counts?.suspended || 0,
    available: counts?.available || 0,
  };
};

const getShopStats = async () => {
  const ShopModel = mongoose.models.Shop;
  if (!ShopModel) {
    return { total: 0, active: 0, inactive: 0 };
  }

  const [counts] = await ShopModel.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        active: {
          $sum: { $cond: [{ $eq: ["$status", "ACTIVE"] }, 1, 0] },
        },
        inactive: {
          $sum: { $cond: [{ $eq: ["$status", "INACTIVE"] }, 1, 0] },
        },
      },
    },
  ]);

  return {
    total: counts?.total || 0,
    active: counts?.active || 0,
    inactive: counts?.inactive || 0,
  };
};

const getInventoryStats = async () => {
  const InventoryItemModel = mongoose.models.InventoryItem;
  if (!InventoryItemModel) {
    return {
      productCount: 0,
      totalBaseEggs: 0,
      availableBaseEggs: 0,
      reservedBaseEggs: 0,
      lowStockCount: 0,
      lowStockItems: [],
    };
  }

  const [summary] = await InventoryItemModel.aggregate([
    { $match: { isActive: true } },
    {
      $group: {
        _id: null,
        productCount: { $sum: 1 },
        totalBaseEggs: { $sum: "$totalBaseEggs" },
        availableBaseEggs: { $sum: "$availableBaseEggs" },
        reservedBaseEggs: { $sum: "$reservedBaseEggs" },
        lowStockCount: {
          $sum: {
            $cond: [
              { $lte: ["$availableBaseEggs", "$minimumStockBaseEggs"] },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);

  const lowStockItems = await InventoryItemModel.find({
    isActive: true,
    $expr: { $lte: ["$availableBaseEggs", "$minimumStockBaseEggs"] },
  })
    .select(
      "itemName eggType grade availableBaseEggs minimumStockBaseEggs minimumStockConfig"
    )
    .sort({ availableBaseEggs: 1 })
    .limit(5)
    .lean();

  return {
    productCount: summary?.productCount || 0,
    totalBaseEggs: summary?.totalBaseEggs || 0,
    availableBaseEggs: summary?.availableBaseEggs || 0,
    reservedBaseEggs: summary?.reservedBaseEggs || 0,
    lowStockCount: summary?.lowStockCount || 0,
    lowStockItems: lowStockItems.map((item) => ({
      id: item._id.toString(),
      itemName: item.itemName,
      eggType: item.eggType,
      grade: item.grade,
      availableBaseEggs: item.availableBaseEggs,
      minimumStockBaseEggs: item.minimumStockBaseEggs,
      minimumStockConfig: item.minimumStockConfig,
    })),
  };
};

export const getAdminDashboardMetrics = async (actingUser) => {
  const [
    deliveryPersonnel,
    shops,
    inventory,
    unreadNotifications,
    pendingUsers,
    recentAuditLogs,
  ] = await Promise.all([
    getDeliveryPersonnelStats(),
    getShopStats(),
    getInventoryStats(),
    Notification.countDocuments({
      recipient: actingUser._id,
      isRead: false,
    }),
    User.find({
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    })
      .select("fullName email phone role createdAt")
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
    AuditLog.find({})
      .populate("user", "fullName email role")
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
  ]);

  return {
    deliveryPersonnel,
    shops,
    inventory,
    notifications: {
      unreadCount: unreadNotifications,
    },
    pendingApprovals: pendingUsers.map((u) => ({
      id: u._id.toString(),
      fullName: u.fullName,
      email: u.email,
      phone: u.phone,
      role: u.role,
      createdAt: u.createdAt,
    })),
    recentAuditActivity: recentAuditLogs.map((log) => ({
      id: log._id.toString(),
      action: log.action,
      module: log.module,
      entityType: log.entityType,
      description: log.description,
      createdAt: log.createdAt,
      actor: log.user
        ? {
            id: log.user._id.toString(),
            fullName: log.user.fullName,
            email: log.user.email,
            role: log.user.role,
          }
        : null,
    })),
  };
};
