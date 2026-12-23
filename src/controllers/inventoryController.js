import {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
} from "../constants/inventory.js";
import {
  applyStockMutation,
  createInventoryProduct,
  getInventoryItemById,
  listInventoryItems,
  listInventoryMovements,
  updateInventoryMetadata,
} from "../services/inventoryService.js";
import {
  sendCreated,
  sendPaginated,
  sendSuccess,
} from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getInventoryList = asyncHandler(async (req, res) => {
  const result = await listInventoryItems(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Inventory items retrieved successfully",
    data: result.items,
    pagination: result.pagination,
  });
});

export const createInventoryItem = asyncHandler(async (req, res) => {
  const item = await createInventoryProduct({
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message: "Inventory product created successfully",
    data: { item },
  });
});

export const getInventoryDetail = asyncHandler(async (req, res) => {
  const item = await getInventoryItemById({ itemId: req.params.id });
  return sendSuccess(res, {
    message: "Inventory item retrieved successfully",
    data: { item },
  });
});

export const patchInventoryMetadata = asyncHandler(async (req, res) => {
  const item = await updateInventoryMetadata({
    itemId: req.params.id,
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Inventory configuration updated successfully",
    data: { item },
  });
});

export const addInventoryStock = asyncHandler(async (req, res) => {
  const result = await applyStockMutation({
    itemId: req.params.id,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_IN,
    direction: ADJUSTMENT_DIRECTIONS.INCREASE,
    quantity: req.body.quantity,
    unit: req.body.unit,
    reasonCategory: req.body.reasonCategory,
    reason: req.body.reason,
    idempotencyKey: req.body.idempotencyKey,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Stock added successfully",
    data: result,
  });
});

export const adjustInventoryStock = asyncHandler(async (req, res) => {
  const result = await applyStockMutation({
    itemId: req.params.id,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_ADJUSTMENT,
    direction: req.body.direction,
    quantity: req.body.quantity,
    unit: req.body.unit,
    reasonCategory: req.body.reasonCategory,
    reason: req.body.reason,
    idempotencyKey: req.body.idempotencyKey,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Stock adjusted successfully",
    data: result,
  });
});

export const getInventoryMovements = asyncHandler(async (req, res) => {
  const result = await listInventoryMovements({
    itemId: req.params.id,
    ...(req.validatedQuery || req.query),
  });

  return sendPaginated(res, {
    message: "Inventory movements retrieved successfully",
    data: result.movements,
    pagination: result.pagination,
  });
});
