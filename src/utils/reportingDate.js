import {
  DATE_PRESETS,
  IST_OFFSET_MS,
  MAX_REPORT_RANGE_DAYS,
  REPORT_TIMEZONE,
} from "../constants/reports.js";
import AppError from "./AppError.js";

const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const parseIstDateParts = (dateStr) => {
  const match = DATE_REGEX.exec(String(dateStr || "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
};

export const formatDatePartsYmd = ({ year, month, day }) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(
    day
  ).padStart(2, "0")}`;

export const getIstDateString = (utcDate = new Date()) => {
  const shifted = new Date(new Date(utcDate).getTime() + IST_OFFSET_MS);
  return formatDatePartsYmd({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
};

export const addDaysIst = (dateStr, deltaDays) => {
  const parts = parseIstDateParts(dateStr);
  if (!parts) {
    throw AppError.badRequest(`Invalid IST date: ${dateStr}`, "INVALID_DATE_RANGE");
  }
  const shifted = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day) + deltaDays * MS_PER_DAY
  );
  return formatDatePartsYmd({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
};

export const istDateStartToUtc = (dateStr) => {
  const parts = parseIstDateParts(dateStr);
  if (!parts) {
    throw AppError.badRequest(`Invalid IST date: ${dateStr}`, "INVALID_DATE_RANGE");
  }
  return new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0) - IST_OFFSET_MS
  );
};

export const istDateEndExclusiveToUtc = (dateStr) => {
  return istDateStartToUtc(addDaysIst(dateStr, 1));
};

export const enumerateIstDays = (startDateStr, endDateStr) => {
  const startUtc = istDateStartToUtc(startDateStr).getTime();
  const endUtc = istDateStartToUtc(endDateStr).getTime();
  const days = [];
  for (let t = startUtc, cur = startDateStr; t <= endUtc; t += MS_PER_DAY) {
    days.push(cur);
    cur = addDaysIst(cur, 1);
  }
  return days;
};

export const formatIstDateTime = (utcDate) => {
  if (!utcDate) return "";
  const d = new Date(utcDate);
  if (Number.isNaN(d.getTime())) return "";
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} IST`;
};

export const resolveReportDateRange = ({
  datePreset = DATE_PRESETS.LAST_30_DAYS,
  startDate = null,
  endDate = null,
  now = new Date(),
  maxRangeDays = MAX_REPORT_RANGE_DAYS,
} = {}) => {
  const todayIst = getIstDateString(now);
  let resolvedStart;
  let resolvedEnd;
  let resolvedPreset = datePreset || DATE_PRESETS.LAST_30_DAYS;

  if (startDate || endDate) {
    resolvedPreset = DATE_PRESETS.CUSTOM;
  }

  switch (resolvedPreset) {
    case DATE_PRESETS.TODAY:
      resolvedStart = todayIst;
      resolvedEnd = todayIst;
      break;
    case DATE_PRESETS.YESTERDAY: {
      const y = addDaysIst(todayIst, -1);
      resolvedStart = y;
      resolvedEnd = y;
      break;
    }
    case DATE_PRESETS.LAST_7_DAYS:
      resolvedStart = addDaysIst(todayIst, -6);
      resolvedEnd = todayIst;
      break;
    case DATE_PRESETS.LAST_30_DAYS:
      resolvedStart = addDaysIst(todayIst, -29);
      resolvedEnd = todayIst;
      break;
    case DATE_PRESETS.THIS_MONTH: {
      const { year, month } = parseIstDateParts(todayIst);
      resolvedStart = formatDatePartsYmd({ year, month, day: 1 });
      resolvedEnd = todayIst;
      break;
    }
    case DATE_PRESETS.PREVIOUS_MONTH: {
      const { year, month } = parseIstDateParts(todayIst);
      const prevYear = month === 1 ? year - 1 : year;
      const prevMonth = month === 1 ? 12 : month - 1;
      const firstOfCurrMonth = formatDatePartsYmd({ year, month, day: 1 });
      resolvedStart = formatDatePartsYmd({
        year: prevYear,
        month: prevMonth,
        day: 1,
      });
      resolvedEnd = addDaysIst(firstOfCurrMonth, -1);
      break;
    }
    case DATE_PRESETS.CUSTOM: {
      if (!startDate || !endDate) {
        throw AppError.badRequest(
          "Both startDate and endDate (YYYY-MM-DD) are required for a CUSTOM date range",
          "INVALID_DATE_RANGE"
        );
      }
      if (!parseIstDateParts(startDate) || !parseIstDateParts(endDate)) {
        throw AppError.badRequest(
          "startDate and endDate must be valid YYYY-MM-DD calendar dates",
          "INVALID_DATE_RANGE"
        );
      }
      resolvedStart = startDate;
      resolvedEnd = endDate;
      break;
    }
    default:
      throw AppError.badRequest(
        `Unsupported date preset: ${resolvedPreset}`,
        "INVALID_DATE_RANGE"
      );
  }

  const startUtc = istDateStartToUtc(resolvedStart);
  const endUtc = istDateEndExclusiveToUtc(resolvedEnd);

  if (startUtc.getTime() >= endUtc.getTime()) {
    throw AppError.badRequest(
      "startDate cannot be after endDate",
      "INVALID_DATE_RANGE"
    );
  }

  const daySpan = Math.round((endUtc.getTime() - startUtc.getTime()) / MS_PER_DAY);
  if (daySpan > maxRangeDays) {
    throw AppError.badRequest(
      `Date range cannot exceed ${maxRangeDays} days (requested ${daySpan} days)`,
      "DATE_RANGE_TOO_LARGE"
    );
  }

  return {
    timezone: REPORT_TIMEZONE,
    datePreset: resolvedPreset,
    startDate: resolvedStart,
    endDate: resolvedEnd,
    daySpan,
    startUtc,
    endUtc,
  };
};
