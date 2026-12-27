import {
  getAnalyticsDashboardReport,
  getDeliveriesReport,
  getPaymentReconciliationReport,
  getPaymentsReport,
  getReceivablesReport,
  getSalesReport,
} from "../services/reportAnalyticsService.js";
import { streamReportExport } from "../services/reportExportService.js";
import {
  getInventoryMovementsReport,
  getInventoryReport,
  getPersonnelPerformanceReport,
  getReturnsDiscrepancyReport,
  getShopPerformanceReport,
} from "../services/reportOperationsService.js";
import { getOrdersReport } from "../services/orderReportService.js";
import { sendPaginated, sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../utils/logger.js";

export const getDashboardAnalyticsController = asyncHandler(async (req, res) => {
  const data = await getAnalyticsDashboardReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Analytics dashboard metrics retrieved successfully",
    data,
  });
});

export const getDeliveriesReportController = asyncHandler(async (req, res) => {
  const result = await getDeliveriesReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Delivery report retrieved successfully",
    data: {
      dateRange: result.dateRange,
      rows: result.rows,
    },
    meta: { pagination: result.pagination },
  });
});

export const getOrdersReportController = asyncHandler(async (req, res) => {
  const result = await getOrdersReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Order operational report retrieved successfully",
    data: {
      dateRange: result.dateRange,
      summary: result.summary,
      fulfillmentBreakdown: result.fulfillmentBreakdown,
      durations: result.durations,
      charts: result.charts,
      filterOptions: result.filterOptions,
      rows: result.rows,
    },
    meta: { pagination: result.pagination },
  });
});

export const getSalesReportController = asyncHandler(async (req, res) => {
  const data = await getSalesReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Sales report retrieved successfully",
    data,
  });
});

export const getPaymentsReportController = asyncHandler(async (req, res) => {
  const result = await getPaymentsReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Payment collection report retrieved successfully",
    data: {
      dateRange: result.dateRange,
      summary: result.summary,
      trend: result.trend,
      rows: result.rows,
    },
    meta: { pagination: result.pagination },
  });
});

export const getReceivablesReportController = asyncHandler(
  async (req, res) => {
    const result = await getReceivablesReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Outstanding receivables report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        summary: result.summary,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const getPaymentReconciliationReportController = asyncHandler(
  async (req, res) => {
    const result = await getPaymentReconciliationReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Payment consistency audit report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        summary: result.summary,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const getInventoryReportController = asyncHandler(async (req, res) => {
  const result = await getInventoryReport(req.validatedQuery);
  return sendSuccess(res, {
    message: "Inventory stock report retrieved successfully",
    data: {
      dateRange: result.dateRange,
      stockTotals: result.stockTotals,
      byEggType: result.byEggType,
      movementSummary: result.movementSummary,
      rows: result.rows,
    },
    meta: { pagination: result.pagination },
  });
});

export const getInventoryMovementsReportController = asyncHandler(
  async (req, res) => {
    const result = await getInventoryMovementsReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Inventory movements audit report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        summary: result.summary,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const getReturnsDiscrepancyReportController = asyncHandler(
  async (req, res) => {
    const result = await getReturnsDiscrepancyReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Returns and loss discrepancy report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        summary: result.summary,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const getShopPerformanceReportController = asyncHandler(
  async (req, res) => {
    const result = await getShopPerformanceReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Shop performance report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        summary: result.summary,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const getPersonnelPerformanceReportController = asyncHandler(
  async (req, res) => {
    const result = await getPersonnelPerformanceReport(req.validatedQuery);
    return sendSuccess(res, {
      message: "Delivery personnel performance report retrieved successfully",
      data: {
        dateRange: result.dateRange,
        methodologyNote: result.methodologyNote,
        rows: result.rows,
      },
      meta: { pagination: result.pagination },
    });
  }
);

export const exportReportController = asyncHandler(async (req, res) => {
  const { reportType } = req.params;
  const { exportedCount, format } = await streamReportExport({
    reportType,
    query: req.validatedQuery,
    res,
  });

  logger.info(
    {
      reportType,
      format,
      exportedCount,
      requestedByRole: req.user.role,
    },
    "Administrator generated report export"
  );
});
