import {
  EXPORT_FORMATS,
  MAX_EXPORT_ROWS,
  REPORT_EXPORT_TYPES,
  REPORT_TIMEZONE,
} from "../constants/reports.js";
import AppError from "../utils/AppError.js";
import { formatPaiseToInr } from "../utils/currency.js";
import { formatIstDateTime } from "../utils/reportingDate.js";
import { buildReportXlsxBuffer } from "../utils/xlsxWriter.js";
import {
  getDeliveriesReport,
  getPaymentReconciliationReport,
  getPaymentsReport,
  getReceivablesReport,
  getSalesReport,
} from "./reportAnalyticsService.js";
import {
  getInventoryMovementsReport,
  getInventoryReport,
  getPersonnelPerformanceReport,
  getReturnsDiscrepancyReport,
  getShopPerformanceReport,
} from "./reportOperationsService.js";
import { getOrdersReport } from "./orderReportService.js";

const FORMULA_TRIGGER_REGEX = /^[\s\u0000-\u001F]*[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection in user-controlled strings
 * for CSV and XLSX exports without corrupting numeric cells.
 */
export const sanitizeSpreadsheetText = (value) => {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (FORMULA_TRIGGER_REGEX.test(str)) {
    return `'${str}`;
  }
  return str;
};

const formatCsvField = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  const safe = sanitizeSpreadsheetText(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
};

const formatNullablePaise = (paise) =>
  paise === null || paise === undefined ? "" : paise;

const REPORT_EXPORT_SPECS = {
  [REPORT_EXPORT_TYPES.ORDERS]: {
    title: "Green Valley Eggs — Shop Order Operations Report",
    filenamePrefix: "orders-report",
    columns: [
      { header: "Order Ref", key: "orderReference", width: 18, type: "text" },
      { header: "Order Date (IST)", key: "submittedAtIst", width: 24, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Shop City", key: "shopCity", width: 16, type: "text" },
      { header: "Order Status", key: "orderStatus", width: 18, type: "text" },
      { header: "Item Summary", key: "itemsSummary", width: 32, type: "text" },
      { header: "Ordered Qty (Eggs)", key: "totalBaseEggs", width: 16, type: "int" },
      { header: "Order Estimate (Paise)", key: "orderEstimatePaise", width: 18, type: "int" },
      { header: "Order Estimate (INR)", key: "orderEstimateInr", width: 18, type: "text" },
      { header: "Fulfillment Outcome", key: "fulfillmentOutcome", width: 18, type: "text" },
      { header: "Dispatched Eggs", key: "dispatchedEggs", width: 16, type: "int" },
      { header: "Delivered Eggs", key: "deliveredEggs", width: 16, type: "int" },
      { header: "Undelivered Eggs", key: "undeliveredEggs", width: 16, type: "int" },
      { header: "Damaged Eggs", key: "damagedEggs", width: 14, type: "int" },
      { header: "Linked Delivery Ref", key: "linkedDeliveryReference", width: 18, type: "text" },
      { header: "Delivery Status", key: "deliveryStatus", width: 16, type: "text" },
      { header: "Delivery Created (IST)", key: "deliveryCreatedAtIst", width: 24, type: "text" },
      { header: "Dispatched (IST)", key: "dispatchedAtIst", width: 24, type: "text" },
      { header: "Completed (IST)", key: "completedAtIst", width: 24, type: "text" },
      { header: "Auth Billable (Paise)", key: "billablePaise", width: 18, type: "int" },
      { header: "Auth Billable (INR)", key: "billableInr", width: 18, type: "text" },
      { header: "Verified Paid (Paise)", key: "verifiedPaidPaise", width: 18, type: "int" },
      { header: "Verified Paid (INR)", key: "verifiedPaidInr", width: 18, type: "text" },
      { header: "Outstanding (Paise)", key: "outstandingPaise", width: 18, type: "int" },
      { header: "Outstanding (INR)", key: "outstandingInr", width: 18, type: "text" },
      { header: "Payment Status", key: "paymentStatus", width: 20, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      submittedAtIst: formatIstDateTime(r.submittedAt),
      orderEstimateInr: formatPaiseToInr(r.orderEstimatePaise),
      fulfillmentOutcome: r.fulfillmentOutcome || "",
      dispatchedEggs: r.fulfillmentSummary?.dispatchedEggs ?? "",
      deliveredEggs: r.fulfillmentSummary?.deliveredEggs ?? "",
      undeliveredEggs: r.fulfillmentSummary?.undeliveredEggs ?? "",
      damagedEggs: r.fulfillmentSummary?.damagedEggs ?? "",
      linkedDeliveryReference: r.linkedDeliveryReference || "",
      deliveryStatus: r.deliveryStatus || "",
      deliveryCreatedAtIst: formatIstDateTime(r.deliveryCreatedAt),
      dispatchedAtIst: formatIstDateTime(r.dispatchedAt),
      completedAtIst: formatIstDateTime(r.completedAt),
      billablePaise: formatNullablePaise(r.billablePaise),
      billableInr: formatPaiseToInr(r.billablePaise),
      verifiedPaidPaise: r.linkedDeliveryId ? r.verifiedPaidPaise ?? 0 : "",
      verifiedPaidInr: r.linkedDeliveryId
        ? formatPaiseToInr(r.verifiedPaidPaise ?? 0)
        : "",
      outstandingPaise: formatNullablePaise(r.outstandingPaise),
      outstandingInr: formatPaiseToInr(r.outstandingPaise),
      paymentStatus: r.paymentStatus || "",
    }),
  },
  [REPORT_EXPORT_TYPES.DELIVERIES]: {
    title: "Green Valley Eggs — Delivery Operations Report",
    filenamePrefix: "delivery-report",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Created (IST)", key: "createdAtIst", width: 24, type: "text" },
      { header: "Dispatched (IST)", key: "dispatchedAtIst", width: 24, type: "text" },
      { header: "Completed (IST)", key: "completedAtIst", width: 24, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Shop City", key: "shopCity", width: 16, type: "text" },
      { header: "Assigned Driver", key: "driverName", width: 22, type: "text" },
      { header: "Delivery Status", key: "deliveryStatus", width: 16, type: "text" },
      { header: "Reconciliation Status", key: "reconciliationStatus", width: 22, type: "text" },
      { header: "Return Status", key: "returnStatus", width: 20, type: "text" },
      { header: "Payment Status", key: "paymentStatus", width: 20, type: "text" },
      { header: "Dispatched Eggs", key: "dispatchedEggs", width: 16, type: "int" },
      { header: "Delivered Eggs", key: "deliveredEggs", width: 16, type: "int" },
      { header: "Undelivered Eggs", key: "undeliveredEggs", width: 16, type: "int" },
      { header: "Damaged Eggs", key: "damagedEggs", width: 14, type: "int" },
      { header: "Sound Returned Eggs", key: "confirmedReturnedSoundEggs", width: 18, type: "int" },
      { header: "Missing Eggs", key: "finalMissingEggs", width: 14, type: "int" },
      { header: "Billable (Paise)", key: "billablePaise", width: 16, type: "int" },
      { header: "Billable (INR)", key: "billableInr", width: 16, type: "text" },
      { header: "Verified Paid (Paise)", key: "verifiedPaidPaise", width: 18, type: "int" },
      { header: "Verified Paid (INR)", key: "verifiedPaidInr", width: 16, type: "text" },
      { header: "Outstanding (Paise)", key: "outstandingPaise", width: 18, type: "int" },
      { header: "Outstanding (INR)", key: "outstandingInr", width: 16, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      createdAtIst: formatIstDateTime(r.createdAt),
      dispatchedAtIst: formatIstDateTime(r.dispatchedAt),
      completedAtIst: formatIstDateTime(r.completedAt),
      billablePaise: formatNullablePaise(r.billablePaise),
      billableInr: formatPaiseToInr(r.billablePaise),
      verifiedPaidInr: formatPaiseToInr(r.verifiedPaidPaise),
      outstandingPaise: formatNullablePaise(r.outstandingPaise),
      outstandingInr: formatPaiseToInr(r.outstandingPaise),
    }),
  },
  [REPORT_EXPORT_TYPES.SALES]: {
    title: "Green Valley Eggs — Approved Sales & Pricing Snapshot Report",
    filenamePrefix: "sales-report",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Reconciled Approved (IST)", key: "reviewedAtIst", width: 24, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Product Name", key: "itemName", width: 24, type: "text" },
      { header: "Egg Type", key: "eggType", width: 16, type: "text" },
      { header: "Delivered Eggs", key: "deliveredEggs", width: 16, type: "int" },
      { header: "Frozen Price/Egg (Paise)", key: "pricePerEggPaise", width: 20, type: "int" },
      { header: "Frozen Price/Egg (INR)", key: "pricePerEggInr", width: 18, type: "text" },
      { header: "Price Source", key: "priceSource", width: 16, type: "text" },
      { header: "Billable (Paise)", key: "lineBillablePaise", width: 16, type: "int" },
      { header: "Billable (INR)", key: "lineBillableInr", width: 16, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      reviewedAtIst: formatIstDateTime(r.reviewedAt),
      pricePerEggInr: formatPaiseToInr(r.pricePerEggPaise),
      lineBillableInr: formatPaiseToInr(r.lineBillablePaise),
    }),
  },
  [REPORT_EXPORT_TYPES.PAYMENTS]: {
    title: "Green Valley Eggs — Payment Collections Report",
    filenamePrefix: "payments-report",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Method", key: "paymentMethod", width: 12, type: "text" },
      { header: "Amount (Paise)", key: "amountPaise", width: 16, type: "int" },
      { header: "Amount (INR)", key: "amountInr", width: 16, type: "text" },
      { header: "Transaction Ref", key: "transactionReference", width: 22, type: "text" },
      { header: "Verification Status", key: "verificationStatus", width: 22, type: "text" },
      { header: "Submitted At (IST)", key: "submittedAtIst", width: 24, type: "text" },
      { header: "Submitted By", key: "submittedBy", width: 20, type: "text" },
      { header: "Decision At (IST)", key: "verifiedAtIst", width: 24, type: "text" },
      { header: "Decision By", key: "verifiedBy", width: 20, type: "text" },
      { header: "Rejection Reason", key: "rejectionReason", width: 28, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      amountInr: formatPaiseToInr(r.amountPaise),
      submittedAtIst: formatIstDateTime(r.submittedAt),
      verifiedAtIst: formatIstDateTime(r.verifiedAt),
    }),
  },
  [REPORT_EXPORT_TYPES.RECEIVABLES]: {
    title: "Green Valley Eggs — Outstanding Receivables Report",
    filenamePrefix: "receivables-report",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Delivery Status", key: "deliveryStatus", width: 16, type: "text" },
      { header: "Payment Status", key: "paymentStatus", width: 20, type: "text" },
      { header: "Original Due (Paise)", key: "originalAmountDuePaise", width: 18, type: "int" },
      { header: "Original Due (INR)", key: "originalDueInr", width: 16, type: "text" },
      { header: "Verified Paid (Paise)", key: "verifiedPaidPaise", width: 18, type: "int" },
      { header: "Verified Paid (INR)", key: "verifiedPaidInr", width: 16, type: "text" },
      { header: "Pending Verification (Paise)", key: "pendingVerificationPaise", width: 22, type: "int" },
      { header: "Pending Verification (INR)", key: "pendingInr", width: 20, type: "text" },
      { header: "Outstanding (Paise)", key: "outstandingPaise", width: 18, type: "int" },
      { header: "Outstanding (INR)", key: "outstandingInr", width: 16, type: "text" },
      { header: "Credit Authorized", key: "creditLabel", width: 16, type: "text" },
      { header: "Credit Auth At (IST)", key: "creditAuthAtIst", width: 24, type: "text" },
      { header: "Credit Reason", key: "creditClosureReason", width: 28, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      originalDueInr: formatPaiseToInr(r.originalAmountDuePaise),
      verifiedPaidInr: formatPaiseToInr(r.verifiedPaidPaise),
      pendingInr: formatPaiseToInr(r.pendingVerificationPaise),
      outstandingInr: formatPaiseToInr(r.outstandingPaise),
      creditLabel: r.creditClosureAuthorized ? "YES" : "NO",
      creditAuthAtIst: formatIstDateTime(r.creditClosureAuthorizedAt),
    }),
  },
  [REPORT_EXPORT_TYPES.PAYMENT_RECONCILIATION]: {
    title: "Green Valley Eggs — Payment Summary Consistency Audit",
    filenamePrefix: "payment-reconciliation-audit",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Reconciled At (IST)", key: "reconciledAtIst", width: 24, type: "text" },
      { header: "Consistent", key: "consistentLabel", width: 12, type: "text" },
      { header: "Mismatches", key: "mismatchSummary", width: 28, type: "text" },
      { header: "Auth Due (Paise)", key: "authoritativeDuePaise", width: 16, type: "int" },
      { header: "Stored Due (Paise)", key: "storedDuePaise", width: 16, type: "int" },
      { header: "Auth Verified (Paise)", key: "authoritativeVerifiedPaise", width: 18, type: "int" },
      { header: "Stored Verified (Paise)", key: "storedVerifiedPaise", width: 18, type: "int" },
      { header: "Auth Outstanding (Paise)", key: "authoritativeOutstandingPaise", width: 20, type: "int" },
      { header: "Stored Outstanding (Paise)", key: "storedOutstandingPaise", width: 20, type: "int" },
      { header: "Auth Status", key: "authoritativeStatus", width: 18, type: "text" },
      { header: "Stored Status", key: "storedStatus", width: 18, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      reconciledAtIst: formatIstDateTime(r.reconciledAt),
      consistentLabel: r.isConsistent ? "CONSISTENT" : "MISMATCH",
      mismatchSummary: (r.mismatches || []).join(", "),
      authoritativeDuePaise: formatNullablePaise(r.authoritativeDuePaise),
      storedDuePaise: formatNullablePaise(r.storedDuePaise),
      authoritativeOutstandingPaise: formatNullablePaise(
        r.authoritativeOutstandingPaise
      ),
      storedOutstandingPaise: formatNullablePaise(r.storedOutstandingPaise),
    }),
  },
  [REPORT_EXPORT_TYPES.INVENTORY]: {
    title: "Green Valley Eggs — Current Warehouse Inventory Report",
    filenamePrefix: "inventory-stock-report",
    columns: [
      { header: "Product Name", key: "itemName", width: 26, type: "text" },
      { header: "Egg Type", key: "eggType", width: 16, type: "text" },
      { header: "Grade", key: "grade", width: 14, type: "text" },
      { header: "Active", key: "activeLabel", width: 10, type: "text" },
      { header: "Total Eggs", key: "totalBaseEggs", width: 14, type: "int" },
      { header: "Available Eggs", key: "availableBaseEggs", width: 16, type: "int" },
      { header: "Reserved Eggs", key: "reservedBaseEggs", width: 14, type: "int" },
      { header: "Min Stock Eggs", key: "minimumStockBaseEggs", width: 16, type: "int" },
      { header: "Low Stock", key: "lowStockLabel", width: 12, type: "text" },
      { header: "Available Trays", key: "fullTrays", width: 16, type: "int" },
      { header: "Eggs/Tray", key: "eggsPerTray", width: 12, type: "int" },
      { header: "Price/Egg (Paise)", key: "pricePerEggPaise", width: 16, type: "int" },
      { header: "Price/Egg (INR)", key: "priceInr", width: 16, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      activeLabel: r.isActive ? "ACTIVE" : "INACTIVE",
      lowStockLabel: r.isLowStock ? "LOW STOCK" : "OK",
      fullTrays: r.availableEquivalent?.fullTrays ?? 0,
      eggsPerTray: r.packagingConfig?.eggsPerTray ?? "",
      pricePerEggPaise: formatNullablePaise(r.pricePerEggPaise),
      priceInr: formatPaiseToInr(r.pricePerEggPaise),
    }),
  },
  [REPORT_EXPORT_TYPES.INVENTORY_MOVEMENTS]: {
    title: "Green Valley Eggs — Inventory Movement Audit Ledger",
    filenamePrefix: "inventory-movements-audit",
    columns: [
      { header: "Timestamp (IST)", key: "createdAtIst", width: 24, type: "text" },
      { header: "Product", key: "itemName", width: 24, type: "text" },
      { header: "Movement Type", key: "movementType", width: 26, type: "text" },
      { header: "Ledger Category", key: "movementCategory", width: 18, type: "text" },
      { header: "Previous Balance", key: "previousBaseQuantity", width: 16, type: "int" },
      { header: "New Balance", key: "newBaseQuantity", width: 14, type: "int" },
      { header: "Stock Delta", key: "baseQuantityDelta", width: 14, type: "int" },
      { header: "Affected Eggs", key: "affectedBaseEggs", width: 14, type: "int" },
      { header: "Related Delivery", key: "deliveryReference", width: 18, type: "text" },
      { header: "Related Order", key: "orderReference", width: 18, type: "text" },
      { header: "Actor", key: "actorName", width: 20, type: "text" },
      { header: "Reason", key: "reason", width: 34, type: "text" },
      { header: "Operation Key", key: "operationKey", width: 36, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      createdAtIst: formatIstDateTime(r.createdAt),
    }),
  },
  [REPORT_EXPORT_TYPES.RETURNS]: {
    title: "Green Valley Eggs — Warehouse Return & Discrepancy Report",
    filenamePrefix: "returns-discrepancy-report",
    columns: [
      { header: "Delivery Ref", key: "deliveryReference", width: 18, type: "text" },
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "Driver Name", key: "driverName", width: 20, type: "text" },
      { header: "Return Status", key: "returnStatus", width: 22, type: "text" },
      { header: "Variance Class", key: "varianceType", width: 16, type: "text" },
      { header: "Approved Undelivered", key: "approvedUndeliveredEggs", width: 20, type: "int" },
      { header: "Driver Returned", key: "driverReturnedEggs", width: 16, type: "int" },
      { header: "Driver Shortage", key: "driverShortageEggs", width: 16, type: "int" },
      { header: "Warehouse Received", key: "warehouseReceivedEggs", width: 18, type: "int" },
      { header: "Sound Restored", key: "acceptedSoundEggs", width: 16, type: "int" },
      { header: "Shop Damaged", key: "shopDamagedEggs", width: 14, type: "int" },
      { header: "Warehouse Damaged", key: "warehouseDamagedEggs", width: 18, type: "int" },
      { header: "Dock Shortage", key: "warehouseShortageEggs", width: 16, type: "int" },
      { header: "Authorized Surplus", key: "authorizedSurplusEggs", width: 18, type: "int" },
      { header: "Final Missing", key: "finalMissingEggs", width: 14, type: "int" },
    ],
    mapRow: (r) => ({
      ...r,
      varianceType: r.varianceType || "",
      warehouseReceivedEggs:
        r.warehouseReceivedEggs === null ? "" : r.warehouseReceivedEggs,
    }),
  },
  [REPORT_EXPORT_TYPES.SHOPS]: {
    title: "Green Valley Eggs — Shop Performance Report",
    filenamePrefix: "shop-performance-report",
    columns: [
      { header: "Shop Name", key: "shopName", width: 24, type: "text" },
      { header: "City", key: "city", width: 16, type: "text" },
      { header: "Status", key: "status", width: 12, type: "text" },
      { header: "Deliveries", key: "totalDeliveries", width: 12, type: "int" },
      { header: "Completed", key: "completedDeliveries", width: 12, type: "int" },
      { header: "Delivered Eggs", key: "totalDeliveredEggs", width: 16, type: "int" },
      { header: "Billable (Paise)", key: "totalBillablePaise", width: 16, type: "int" },
      { header: "Billable (INR)", key: "billableInr", width: 16, type: "text" },
      { header: "Verified Paid (Paise)", key: "totalVerifiedPaidPaise", width: 18, type: "int" },
      { header: "Verified Paid (INR)", key: "verifiedInr", width: 16, type: "text" },
      { header: "Outstanding (Paise)", key: "outstandingPaise", width: 18, type: "int" },
      { header: "Outstanding (INR)", key: "outstandingInr", width: 16, type: "text" },
      { header: "Pending Verification (Paise)", key: "pendingVerificationPaise", width: 22, type: "int" },
      { header: "Damaged Eggs", key: "totalDamagedEggs", width: 14, type: "int" },
      { header: "Credit Closures", key: "creditClosureCount", width: 16, type: "int" },
      { header: "Last Delivery (IST)", key: "lastDeliveryIst", width: 24, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      billableInr: formatPaiseToInr(r.totalBillablePaise),
      verifiedInr: formatPaiseToInr(r.totalVerifiedPaidPaise),
      outstandingInr: formatPaiseToInr(r.outstandingPaise),
      totalDamagedEggs:
        (r.shopDamagedEggs || 0) + (r.warehouseDamagedEggs || 0),
      lastDeliveryIst: formatIstDateTime(r.lastDeliveryDate),
    }),
  },
  [REPORT_EXPORT_TYPES.DELIVERY_PERSONNEL]: {
    title: "Green Valley Eggs — Delivery Personnel Operations Report",
    filenamePrefix: "delivery-personnel-report",
    columns: [
      { header: "Personnel Name", key: "fullName", width: 24, type: "text" },
      { header: "Account Status", key: "accountStatus", width: 18, type: "text" },
      { header: "Assigned Deliveries", key: "totalAssigned", width: 18, type: "int" },
      { header: "Accepted Cycles", key: "acceptedCycles", width: 16, type: "int" },
      { header: "Rejected Cycles", key: "rejectedCycles", width: 16, type: "int" },
      { header: "Dispatched", key: "dispatchedDeliveries", width: 12, type: "int" },
      { header: "Completed", key: "completedDeliveries", width: 12, type: "int" },
      { header: "Dispatched Eggs", key: "totalDispatchedEggs", width: 16, type: "int" },
      { header: "Delivered Eggs", key: "totalDeliveredEggs", width: 16, type: "int" },
      { header: "Returned Sound Eggs", key: "totalReturnedSoundEggs", width: 18, type: "int" },
      { header: "Reported Damaged Eggs", key: "shopDamagedEggsReported", width: 20, type: "int" },
      { header: "Warehouse Damaged Eggs", key: "warehouseDamagedEggs", width: 20, type: "int" },
      { header: "Driver Shortage", key: "driverShortageEggs", width: 16, type: "int" },
      { header: "Final Missing", key: "finalMissingEggs", width: 14, type: "int" },
      { header: "Avg Completion (min)", key: "avgCompletionStr", width: 18, type: "text" },
      { header: "Avg Rec Delay (min)", key: "avgDelayStr", width: 18, type: "text" },
    ],
    mapRow: (r) => ({
      ...r,
      avgCompletionStr:
        r.avgCompletionMinutes !== null ? String(r.avgCompletionMinutes) : "—",
      avgDelayStr:
        r.avgReconciliationDelayMinutes !== null
          ? String(r.avgReconciliationDelayMinutes)
          : "—",
    }),
  },
};

REPORT_EXPORT_SPECS[REPORT_EXPORT_TYPES.DISCREPANCIES] =
  REPORT_EXPORT_SPECS[REPORT_EXPORT_TYPES.RETURNS];

const resolveExportRowsAndRange = async (reportType, query) => {
  switch (reportType) {
    case REPORT_EXPORT_TYPES.ORDERS: {
      const data = await getOrdersReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.DELIVERIES: {
      const data = await getDeliveriesReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.SALES: {
      const data = await getSalesReport(query);
      return {
        dateRange: data.dateRange,
        rows: data.saleLines.slice(0, MAX_EXPORT_ROWS),
      };
    }
    case REPORT_EXPORT_TYPES.PAYMENTS: {
      const data = await getPaymentsReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.RECEIVABLES: {
      const data = await getReceivablesReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.PAYMENT_RECONCILIATION: {
      const data = await getPaymentReconciliationReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.INVENTORY: {
      const data = await getInventoryReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.INVENTORY_MOVEMENTS: {
      const data = await getInventoryMovementsReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.RETURNS:
    case REPORT_EXPORT_TYPES.DISCREPANCIES: {
      const data = await getReturnsDiscrepancyReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.SHOPS: {
      const data = await getShopPerformanceReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    case REPORT_EXPORT_TYPES.DELIVERY_PERSONNEL: {
      const data = await getPersonnelPerformanceReport(query, {
        unpaginatedLimit: MAX_EXPORT_ROWS,
      });
      return { dateRange: data.dateRange, rows: data.rows };
    }
    default:
      throw AppError.badRequest(
        `Unsupported export report type: ${reportType}`,
        "UNSUPPORTED_REPORT_TYPE"
      );
  }
};

export const streamReportExport = async ({ reportType, query, res }) => {
  const spec = REPORT_EXPORT_SPECS[reportType];
  if (!spec) {
    throw AppError.badRequest(
      `Unsupported export report type: ${reportType}`,
      "UNSUPPORTED_REPORT_TYPE"
    );
  }

  const format = query.format || EXPORT_FORMATS.CSV;
  const { dateRange, rows } = await resolveExportRowsAndRange(reportType, query);
  const generatedIst = formatIstDateTime(new Date());
  const dateRangeLabel = `${dateRange.startDate} to ${dateRange.endDate} (${REPORT_TIMEZONE})`;
  const safeFileBase = `${spec.filenamePrefix}_${dateRange.startDate}_to_${dateRange.endDate}`;

  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (format === EXPORT_FORMATS.CSV) {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFileBase}.csv"`
    );

    // UTF-8 BOM + Metadata Banner + Header Row
    res.write("\uFEFF");
    res.write(`${formatCsvField(spec.title)}\r\n`);
    res.write(
      `${formatCsvField("Generated At")},${formatCsvField(generatedIst)},${formatCsvField("Date Range")},${formatCsvField(dateRangeLabel)},${formatCsvField("Rows")},${rows.length}\r\n\r\n`
    );
    res.write(
      `${spec.columns.map((c) => formatCsvField(c.header)).join(",")}\r\n`
    );

    // Write rows in bounded chunks so large exports do not allocate one massive CSV string
    const CHUNK_SIZE = 250;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const slice = rows.slice(i, i + CHUNK_SIZE);
      const lines = slice
        .map((rawRow) => {
          const mapped = spec.mapRow(rawRow);
          return spec.columns
            .map((col) => formatCsvField(mapped[col.key]))
            .join(",");
        })
        .join("\r\n");
      res.write(`${lines}\r\n`);
    }

    res.end();
    return { exportedCount: rows.length, format };
  }

  if (format === EXPORT_FORMATS.XLSX) {
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFileBase}.xlsx"`
    );

    const dataRows = rows.map((rawRow) => {
      const mapped = spec.mapRow(rawRow);
      return spec.columns.map((col) => {
        const val = mapped[col.key];
        if (val === null || val === undefined || val === "") return "";
        if (
          col.type === "int" &&
          (typeof val === "number" ||
            (typeof val === "string" && val.trim() !== "")) &&
          Number.isFinite(Number(val))
        ) {
          return Number(val);
        }
        return sanitizeSpreadsheetText(val);
      });
    });

    const xlsxBuffer = buildReportXlsxBuffer({
      sheetName: "Report",
      frozenRows: 5,
      columns: spec.columns,
      title: sanitizeSpreadsheetText(spec.title),
      metaValues: [
        "Generated At:",
        generatedIst,
        "Date Range:",
        dateRangeLabel,
        "Row Count:",
        rows.length,
      ],
      headerValues: spec.columns.map((c) => c.header),
      dataRows,
    });

    await new Promise((resolve) => {
      res.end(xlsxBuffer, resolve);
    });
    return { exportedCount: rows.length, format };
  }

  throw AppError.badRequest(
    `Unsupported export format: ${format}`,
    "UNSUPPORTED_EXPORT_FORMAT"
  );
};
