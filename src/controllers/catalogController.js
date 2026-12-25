import {
  createCategory,
  deleteShopCatalogOverride,
  getCategoryById,
  getShopkeeperCatalogItem,
  listAdminCatalogItems,
  listCategories,
  listItemPriceHistory,
  listShopCatalogOverrides,
  listShopkeeperCatalog,
  updateCatalogItemConfig,
  updateCatalogItemPrice,
  updateCategory,
  upsertShopCatalogOverride,
} from "../services/catalogService.js";
import {
  sendCreated,
  sendPaginated,
  sendSuccess,
} from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getCategoriesController = asyncHandler(async (req, res) => {
  const result = await listCategories(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Product categories retrieved successfully",
    data: result.categories,
    pagination: result.pagination,
  });
});

export const createCategoryController = asyncHandler(async (req, res) => {
  const category = await createCategory({
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message: "Product category created successfully",
    data: { category },
  });
});

export const getCategoryDetailController = asyncHandler(async (req, res) => {
  const category = await getCategoryById({ categoryId: req.params.id });
  return sendSuccess(res, {
    message: "Product category retrieved successfully",
    data: { category },
  });
});

export const updateCategoryController = asyncHandler(async (req, res) => {
  const category = await updateCategory({
    categoryId: req.params.id,
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Product category updated successfully",
    data: { category },
  });
});

export const getAdminCatalogItemsController = asyncHandler(async (req, res) => {
  const result = await listAdminCatalogItems(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Admin catalog products retrieved successfully",
    data: result.items,
    pagination: result.pagination,
  });
});

export const updateCatalogItemConfigController = asyncHandler(
  async (req, res) => {
    const item = await updateCatalogItemConfig({
      itemId: req.params.id,
      payload: req.body,
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: "Catalog configuration updated successfully",
      data: { item },
    });
  }
);

export const updateCatalogItemPriceController = asyncHandler(
  async (req, res) => {
    const result = await updateCatalogItemPrice({
      itemId: req.params.id,
      pricePerEggPaise: req.body.pricePerEggPaise,
      changeReason: req.body.changeReason,
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: "Catalog price updated and price history recorded",
      data: result,
    });
  }
);

export const getItemPriceHistoryController = asyncHandler(async (req, res) => {
  const result = await listItemPriceHistory({
    itemId: req.params.id,
    ...(req.validatedQuery || req.query),
  });

  return sendPaginated(res, {
    message: "Product price history retrieved successfully",
    data: result.history,
    pagination: result.pagination,
  });
});

export const getShopCatalogOverridesController = asyncHandler(
  async (req, res) => {
    const result = await listShopCatalogOverrides({
      shopId: req.params.shopId,
    });

    return sendSuccess(res, {
      message: "Shop catalog overrides retrieved successfully",
      data: result,
    });
  }
);

export const upsertShopCatalogOverrideController = asyncHandler(
  async (req, res) => {
    const result = await upsertShopCatalogOverride({
      shopId: req.params.shopId,
      itemId: req.params.itemId,
      payload: req.body,
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: "Shop catalog override saved successfully",
      data: result,
    });
  }
);

export const deleteShopCatalogOverrideController = asyncHandler(
  async (req, res) => {
    const result = await deleteShopCatalogOverride({
      shopId: req.params.shopId,
      itemId: req.params.itemId,
      reason: req.body?.reason || "Removed shop catalog override",
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: "Shop catalog override removed successfully",
      data: result,
    });
  }
);

export const getShopkeeperCatalogController = asyncHandler(async (req, res) => {
  const result = await listShopkeeperCatalog({
    linkedShop: req.linkedShop,
    query: req.validatedQuery || req.query,
  });

  return sendSuccess(res, {
    message: "Shop catalog retrieved successfully",
    data: {
      shopStatusInfo: result.shopStatusInfo,
      items: result.items,
    },
    meta: { pagination: result.pagination },
  });
});

export const getShopkeeperCatalogItemController = asyncHandler(
  async (req, res) => {
    const result = await getShopkeeperCatalogItem({
      linkedShop: req.linkedShop,
      itemId: req.params.itemId,
    });

    return sendSuccess(res, {
      message: "Shop catalog product retrieved successfully",
      data: result,
    });
  }
);
