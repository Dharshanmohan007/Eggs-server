import {
  createShop,
  getShopById,
  listShops,
  provisionShopkeeperForShop,
  reissueShopkeeperActivation,
  unlinkShopkeeperFromShop,
  updateShop,
  updateShopStatus,
} from "../services/shopService.js";
import {
  sendCreated,
  sendPaginated,
  sendSuccess,
} from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getShops = asyncHandler(async (req, res) => {
  const result = await listShops(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Shops retrieved successfully",
    data: result.shops,
    pagination: result.pagination,
  });
});

export const registerShop = asyncHandler(async (req, res) => {
  const shop = await createShop({
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message: "Shop created successfully",
    data: { shop },
  });
});

export const getShopDetail = asyncHandler(async (req, res) => {
  const result = await getShopById({ shopId: req.params.id });
  return sendSuccess(res, {
    message: "Shop details retrieved successfully",
    data: result,
  });
});

export const editShop = asyncHandler(async (req, res) => {
  const shop = await updateShop({
    shopId: req.params.id,
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Shop updated successfully",
    data: { shop },
  });
});

export const changeShopStatus = asyncHandler(async (req, res) => {
  const shop = await updateShopStatus({
    shopId: req.params.id,
    status: req.body.status,
    reason: req.body.reason,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: `Shop ${
      shop.status === "ACTIVE" ? "activated" : "deactivated"
    } successfully`,
    data: { shop },
  });
});

export const provisionShopkeeper = asyncHandler(async (req, res) => {
  const result = await provisionShopkeeperForShop({
    shopId: req.params.id,
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message:
      "Shopkeeper account provisioned and linked. Copy the one-time activation link below.",
    data: result,
  });
});

export const reissueShopkeeperActivationLink = asyncHandler(
  async (req, res) => {
    const result = await reissueShopkeeperActivation({
      shopId: req.params.id,
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message:
        "Fresh one-time shopkeeper activation link generated. Any previous link is now invalid.",
      data: result,
    });
  }
);

export const unlinkShopkeeper = asyncHandler(async (req, res) => {
  const result = await unlinkShopkeeperFromShop({
    shopId: req.params.id,
    reason: req.body.reason,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Shopkeeper account unlinked and sessions revoked successfully.",
    data: result,
  });
});
