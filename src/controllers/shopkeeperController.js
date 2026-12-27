import {
  getShopkeeperDashboardData,
  getShopkeeperProfileData,
} from "../services/shopkeeperPortalService.js";
import { sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getShopkeeperProfile = asyncHandler(async (req, res) => {
  const data = getShopkeeperProfileData({
    user: req.user,
    linkedShop: req.linkedShop,
  });

  return sendSuccess(res, {
    message: "Shopkeeper profile retrieved successfully",
    data,
  });
});

export const getShopkeeperDashboard = asyncHandler(async (req, res) => {
  const result = await getShopkeeperDashboardData({
    user: req.user,
    linkedShop: req.linkedShop,
    query: req.validatedQuery || req.query,
  });

  return sendSuccess(res, {
    message: "Shopkeeper dashboard retrieved successfully",
    data: {
      user: result.user,
      shop: result.shop,
      shopStatusInfo: result.shopStatusInfo,
      summary: result.summary,
      orderSummary: result.orderSummary,
      deliveries: result.deliveries,
    },
    meta: { pagination: result.pagination },
  });
});
