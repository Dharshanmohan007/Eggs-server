export const STOCK_AVAILABILITY_STATUSES = Object.freeze({
  IN_STOCK: "IN_STOCK",
  LOW_STOCK: "LOW_STOCK",
  OUT_OF_STOCK: "OUT_OF_STOCK",
});

export const STOCK_AVAILABILITY_LIST = Object.freeze(
  Object.values(STOCK_AVAILABILITY_STATUSES)
);

export const CATALOG_PRICE_SOURCES = Object.freeze({
  CATALOG: "CATALOG",
  SHOP_CONTRACT: "SHOP_CONTRACT",
});

export const CATALOG_PRICE_SOURCE_LIST = Object.freeze(
  Object.values(CATALOG_PRICE_SOURCES)
);

export const DEFAULT_SHOP_ORDER_CAP_BASE_EGGS = 3000;

export const SKU_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,39}$/;
