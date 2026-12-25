import {
  addCartItem,
  clearShopkeeperCart,
  getShopkeeperCart,
  removeCartItem,
  updateCartItem,
} from "../services/cartService.js";
import { sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getCartController = asyncHandler(async (req, res) => {
  const cart = await getShopkeeperCart({
    linkedShop: req.linkedShop,
  });

  return sendSuccess(res, {
    message: "Shop cart retrieved successfully",
    data: { cart },
  });
});

export const addCartItemController = asyncHandler(async (req, res) => {
  const cart = await addCartItem({
    linkedShop: req.linkedShop,
    actingUser: req.user,
    payload: req.body,
  });

  return sendSuccess(res, {
    message: "Item added to cart successfully",
    data: { cart },
  });
});

export const updateCartItemController = asyncHandler(async (req, res) => {
  const cart = await updateCartItem({
    linkedShop: req.linkedShop,
    actingUser: req.user,
    itemId: req.params.itemId,
    payload: req.body,
  });

  return sendSuccess(res, {
    message: "Cart item updated successfully",
    data: { cart },
  });
});

export const removeCartItemController = asyncHandler(async (req, res) => {
  const cart = await removeCartItem({
    linkedShop: req.linkedShop,
    actingUser: req.user,
    itemId: req.params.itemId,
  });

  return sendSuccess(res, {
    message: "Item removed from cart successfully",
    data: { cart },
  });
});

export const clearCartController = asyncHandler(async (req, res) => {
  const cart = await clearShopkeeperCart({
    linkedShop: req.linkedShop,
    actingUser: req.user,
  });

  return sendSuccess(res, {
    message: "Shop cart cleared successfully",
    data: { cart },
  });
});
