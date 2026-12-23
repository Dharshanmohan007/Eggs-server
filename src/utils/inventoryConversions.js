import { INVENTORY_UNITS } from "../constants/inventory.js";
import AppError from "./AppError.js";

/**
 * Computes how many individual eggs equal 1 unit of the given packaging type
 * using the product's configured packaging ratios.
 */
export const getConversionFactor = (packagingConfig, unit) => {
  const eggsPerTray = Number(packagingConfig?.eggsPerTray);
  const traysPerBox = Number(packagingConfig?.traysPerBox);
  const traysPerRack = Number(packagingConfig?.traysPerRack);

  if (
    !Number.isInteger(eggsPerTray) ||
    eggsPerTray < 1 ||
    !Number.isInteger(traysPerBox) ||
    traysPerBox < 1 ||
    !Number.isInteger(traysPerRack) ||
    traysPerRack < 1
  ) {
    throw AppError.badRequest(
      "Product packaging ratios must all be positive integers",
      "INVALID_PACKAGING_CONFIG"
    );
  }

  switch (unit) {
    case INVENTORY_UNITS.INDIVIDUAL_EGGS:
      return 1;
    case INVENTORY_UNITS.TRAYS:
      return eggsPerTray;
    case INVENTORY_UNITS.BOXES:
      return eggsPerTray * traysPerBox;
    case INVENTORY_UNITS.RACKS:
      return eggsPerTray * traysPerRack;
    default:
      throw AppError.badRequest(
        `Unsupported inventory unit: ${unit}`,
        "INVALID_INVENTORY_UNIT"
      );
  }
};

/**
 * Converts a non-negative integer quantity in the given packaging unit
 * into canonical base eggs (INDIVIDUAL_EGGS).
 */
export const convertToBaseEggs = (quantity, unit, packagingConfig) => {
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw AppError.badRequest(
      "Quantity must be a non-negative integer",
      "INVALID_QUANTITY"
    );
  }

  const conversionFactor = getConversionFactor(packagingConfig, unit);
  const baseEggs = quantity * conversionFactor;

  if (!Number.isSafeInteger(baseEggs)) {
    throw AppError.badRequest(
      "Converted egg quantity exceeds safe integer bounds",
      "QUANTITY_OVERFLOW"
    );
  }

  return {
    baseEggs,
    conversionFactor,
  };
};

/**
 * Derives human-readable packaging equivalents from canonical base eggs.
 */
export const buildPackEquivalents = (baseEggs, packagingConfig) => {
  const safeEggs = Math.max(0, Number(baseEggs || 0));
  const eggsPerTray = packagingConfig.eggsPerTray;
  const eggsPerBox = eggsPerTray * packagingConfig.traysPerBox;
  const eggsPerRack = eggsPerTray * packagingConfig.traysPerRack;

  return {
    individualEggs: safeEggs,
    eggsPerTray,
    eggsPerBox,
    eggsPerRack,
    fullTrays: Math.floor(safeEggs / eggsPerTray),
    remainingAfterTrays: safeEggs % eggsPerTray,
    fullBoxes: Math.floor(safeEggs / eggsPerBox),
    fullRacks: Math.floor(safeEggs / eggsPerRack),
  };
};
