export const PAISE_PER_RUPEE = 100;

export const assertNonNegativeInt = (value, label = "Amount") => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a safe non-negative integer in paise`);
  }
  return value;
};

export const assertPositiveInt = (value, label = "Amount") => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a safe positive integer in paise`);
  }
  return value;
};

export const calculateLineBillablePaise = (deliveredEggs, pricePerEggPaise) => {
  assertNonNegativeInt(deliveredEggs, "Delivered quantity");
  assertPositiveInt(pricePerEggPaise, "Price per egg (paise)");
  const product = deliveredEggs * pricePerEggPaise;
  if (!Number.isSafeInteger(product)) {
    throw new Error("Line billable amount exceeds safe integer range");
  }
  return product;
};

export const sumPaise = (values = []) => {
  let total = 0;
  for (const val of values) {
    assertNonNegativeInt(val, "Currency line value");
    total += val;
    if (!Number.isSafeInteger(total)) {
      throw new Error("Sum exceeds safe integer range");
    }
  }
  return total;
};

export const formatPaiseToInr = (paise) => {
  if (paise === null || paise === undefined) return "Not Configured";
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(Number(paise));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  const formattedWhole = new Intl.NumberFormat("en-IN").format(whole);
  return `${sign}₹${formattedWhole}.${frac}`;
};
