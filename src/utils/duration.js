const UNIT_TO_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

/**
 * Parses compact duration strings like "15m", "7d", or "30d" into milliseconds.
 */
export const parseDurationMs = (durationStr, fallbackMs = 15 * 60 * 1000) => {
  if (typeof durationStr === "number" && Number.isFinite(durationStr)) {
    return durationStr;
  }

  const match = String(durationStr || "")
    .trim()
    .match(/^(\d+)([smhd])$/i);

  if (!match) {
    return fallbackMs;
  }

  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  return value * UNIT_TO_MS[unit];
};

export const escapeRegex = (value = "") =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
