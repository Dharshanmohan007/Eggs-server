import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const buildTestMongoUri = (uri, dbName) => {
  const qIdx = uri.indexOf("?");
  const base = qIdx >= 0 ? uri.slice(0, qIdx) : uri;
  const query = qIdx >= 0 ? uri.slice(qIdx) : "";
  const schemeEnd = base.indexOf("://");
  const slashAfterHost = base.indexOf("/", schemeEnd + 3);
  const hostPart = slashAfterHost >= 0 ? base.slice(0, slashAfterHost) : base;
  return `${hostPart}/${dbName}${query}`;
};

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = buildTestMongoUri(
  process.env.MONGODB_URI,
  "green_valley_eggs_test_s4_schema"
);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const mongoose = (await import("mongoose")).default;
const { default: connectDatabase, disconnectDatabase } = await import(
  "../src/config/db.js"
);
const Order = (await import("../src/models/Order.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const {
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  ASSIGNMENT_STATUSES,
  canTransitionDeliveryStatus,
  DELIVERY_LIFECYCLE_TRANSITIONS,
  DELIVERY_STATUSES,
  PRICE_SOURCE_LIST,
  PRICE_SOURCES,
  RESERVATION_STATUSES,
} = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");
const {
  canTransitionOrderReservationStatus,
  canTransitionOrderStatus,
  ORDER_FULFILLMENT_OUTCOME_LIST,
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUS_LIST,
  ORDER_RESERVATION_STATUSES,
  ORDER_RESERVATION_TRANSITIONS,
  ORDER_STATUS_LIST,
  ORDER_STATUSES,
  ORDER_TRANSITIONS,
} = await import("../src/constants/order.js");

const buildBaseOrderPayload = (overrides = {}) => {
  const shopId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const itemId = new mongoose.Types.ObjectId();
  const orderId = new mongoose.Types.ObjectId();
  const now = new Date();

  return {
    _id: orderId,
    orderReference: `ORD-2026-${Math.floor(10000 + Math.random() * 89999)}`,
    shop: shopId,
    shopSnapshot: {
      shopName: "Stage 4 Schema Shop",
      ownerName: "Owner Name",
      phone: "+919800000001",
      address: "10 Market Road",
      area: "Central",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560001",
    },
    shopkeeper: userId,
    items: [
      {
        inventoryItem: itemId,
        sku: "WH-LG-A",
        itemName: "White Large Grade A",
        eggType: "WHITE_STD",
        grade: "A",
        packagingSnapshot: {
          eggsPerTray: 30,
          traysPerBox: 10,
          traysPerRack: 12,
        },
        requestedUnit: INVENTORY_UNITS.TRAYS,
        requestedQuantity: 2,
        baseEggs: 60,
        pricePerEggPaise: 650,
        priceSource: "SHOP_CONTRACT",
        unitPricePaise: 19500,
        lineTotalPaise: 39000,
      },
    ],
    totalBaseEggs: 60,
    currency: "INR",
    subtotalPaise: 39000,
    totalPaise: 39000,
    priceChecksum: "a".repeat(64),
    orderStatus: ORDER_STATUSES.PENDING_REVIEW,
    reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
    statusHistory: [
      {
        status: ORDER_STATUSES.PENDING_REVIEW,
        previousStatus: null,
        changedBy: userId,
        changedByRole: ROLES.SHOPKEEPER,
        source: ORDER_MUTATION_SOURCES.CHECKOUT,
        reason: "Checkout submission",
        changedAt: now,
      },
    ],
    reservationMetadata: {
      reservedAt: now,
      operationKeyPrefix: `order:${orderId.toString()}`,
    },
    submittedAt: now,
    reviewDeadline: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    createdBy: userId,
    lastUpdatedBy: userId,
    ...overrides,
  };
};

const buildBaseDeliveryPayload = (overrides = {}) => {
  const shopId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const driverId = new mongoose.Types.ObjectId();
  const itemId = new mongoose.Types.ObjectId();
  const now = new Date();

  return {
    deliveryReference: `DEL-2026-${Math.floor(10000 + Math.random() * 89999)}`,
    shop: shopId,
    shopSnapshot: {
      shopName: "Legacy Shop",
      ownerName: "Legacy Owner",
      phone: "+919800000002",
      address: "20 Cross St",
      area: "East",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560002",
    },
    assignedDeliveryPersonnel: driverId,
    createdBy: userId,
    lastUpdatedBy: userId,
    items: [
      {
        inventoryItem: itemId,
        itemNameSnapshot: "White Large Grade A",
        eggTypeSnapshot: "WHITE_STD",
        gradeSnapshot: "A",
        requestedQuantity: 2,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        conversionFactorUsed: 30,
        packagingSnapshot: {
          eggsPerTray: 30,
          traysPerBox: 10,
          traysPerRack: 12,
        },
        neededEggs: 60,
        pricePerEggPaise: 650,
        priceSource: PRICE_SOURCES.CATALOG,
      },
    ],
    totalRequestedBaseEggs: 60,
    deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
    assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
    reservationStatus: RESERVATION_STATUSES.RESERVED,
    assignedAt: now,
    assignmentExpiresAt: new Date(now.getTime() + 30 * 60 * 1000),
    ...overrides,
  };
};

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([Order.init(), Delivery.init()]);
});

after(async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
  } finally {
    await disconnectDatabase();
  }
});

test("Stage 4.1 constants: Order statuses, transitions, reservation states, Delivery transitions, price sources, and notification types", () => {
  // Order statuses
  assert.deepEqual(ORDER_STATUSES, {
    PENDING_REVIEW: "PENDING_REVIEW",
    APPROVED: "APPROVED",
    DELIVERY_CREATED: "DELIVERY_CREATED",
    DISPATCHED: "DISPATCHED",
    COMPLETED: "COMPLETED",
    REJECTED: "REJECTED",
    CANCELLED: "CANCELLED",
    EXPIRED: "EXPIRED",
  });
  assert.equal(ORDER_STATUS_LIST.length, 8);

  // Order transition graph
  assert.equal(
    canTransitionOrderStatus(ORDER_STATUSES.PENDING_REVIEW, ORDER_STATUSES.APPROVED),
    true
  );
  assert.equal(
    canTransitionOrderStatus(
      ORDER_STATUSES.PENDING_REVIEW,
      ORDER_STATUSES.DELIVERY_CREATED
    ),
    false
  );
  assert.equal(
    canTransitionOrderStatus(
      ORDER_STATUSES.APPROVED,
      ORDER_STATUSES.DELIVERY_CREATED
    ),
    true
  );
  assert.equal(
    canTransitionOrderStatus(ORDER_STATUSES.APPROVED, ORDER_STATUSES.DISPATCHED),
    false
  );
  assert.equal(
    canTransitionOrderStatus(
      ORDER_STATUSES.DELIVERY_CREATED,
      ORDER_STATUSES.DISPATCHED
    ),
    true
  );
  assert.equal(
    canTransitionOrderStatus(
      ORDER_STATUSES.DELIVERY_CREATED,
      ORDER_STATUSES.CANCELLED
    ),
    true
  );
  assert.equal(
    canTransitionOrderStatus(
      ORDER_STATUSES.DELIVERY_CREATED,
      ORDER_STATUSES.APPROVED
    ),
    false
  );
  assert.equal(
    canTransitionOrderStatus(ORDER_STATUSES.DISPATCHED, ORDER_STATUSES.COMPLETED),
    true
  );
  assert.equal(
    canTransitionOrderStatus(ORDER_STATUSES.DISPATCHED, ORDER_STATUSES.CANCELLED),
    false
  );

  for (const terminal of [
    ORDER_STATUSES.COMPLETED,
    ORDER_STATUSES.CANCELLED,
    ORDER_STATUSES.REJECTED,
    ORDER_STATUSES.EXPIRED,
  ]) {
    assert.deepEqual(ORDER_TRANSITIONS[terminal], []);
    for (const candidate of ORDER_STATUS_LIST) {
      assert.equal(canTransitionOrderStatus(terminal, candidate), false);
    }
  }

  // Reservation statuses & transitions
  assert.deepEqual(ORDER_RESERVATION_STATUSES, {
    RESERVED: "RESERVED",
    TRANSFERRED_TO_DELIVERY: "TRANSFERRED_TO_DELIVERY",
    DISPATCHED: "DISPATCHED",
    RELEASED: "RELEASED",
  });
  assert.equal(ORDER_RESERVATION_STATUS_LIST.length, 4);

  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.RESERVED,
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
    ),
    true
  );
  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.RESERVED,
      ORDER_RESERVATION_STATUSES.RELEASED
    ),
    true
  );
  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.RESERVED,
      ORDER_RESERVATION_STATUSES.DISPATCHED
    ),
    false
  );
  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
      ORDER_RESERVATION_STATUSES.DISPATCHED
    ),
    true
  );
  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
      ORDER_RESERVATION_STATUSES.RELEASED
    ),
    true
  );
  assert.equal(
    canTransitionOrderReservationStatus(
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
      ORDER_RESERVATION_STATUSES.RESERVED
    ),
    false
  );
  assert.deepEqual(
    ORDER_RESERVATION_TRANSITIONS[ORDER_RESERVATION_STATUSES.DISPATCHED],
    []
  );
  assert.deepEqual(
    ORDER_RESERVATION_TRANSITIONS[ORDER_RESERVATION_STATUSES.RELEASED],
    []
  );

  // Mutation sources & fulfillment outcomes
  assert.equal(ORDER_MUTATION_SOURCES.DELIVERY_CREATED, "DELIVERY_CREATED");
  assert.equal(ORDER_MUTATION_SOURCES.DELIVERY_DISPATCHED, "DELIVERY_DISPATCHED");
  assert.equal(ORDER_MUTATION_SOURCES.DELIVERY_COMPLETED, "DELIVERY_COMPLETED");
  assert.equal(ORDER_MUTATION_SOURCES.DELIVERY_CANCELLED, "DELIVERY_CANCELLED");
  assert.deepEqual(ORDER_FULFILLMENT_OUTCOME_LIST, [
    ORDER_FULFILLMENT_OUTCOMES.FULL,
    ORDER_FULFILLMENT_OUTCOMES.PARTIAL,
    ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY,
  ]);

  // Delivery price sources & lifecycle transition
  assert.equal(PRICE_SOURCES.SHOP_CONTRACT, "SHOP_CONTRACT");
  assert.ok(PRICE_SOURCE_LIST.includes(PRICE_SOURCES.CATALOG));
  assert.ok(PRICE_SOURCE_LIST.includes(PRICE_SOURCES.SHOP_CONTRACT));
  assert.ok(PRICE_SOURCE_LIST.includes(PRICE_SOURCES.ADMIN_OVERRIDE));
  assert.ok(PRICE_SOURCE_LIST.includes(PRICE_SOURCES.UNPRICED));

  assert.equal(
    canTransitionDeliveryStatus(
      DELIVERY_STATUSES.ASSIGNED,
      DELIVERY_STATUSES.RESERVED
    ),
    true
  );
  assert.ok(
    DELIVERY_LIFECYCLE_TRANSITIONS[DELIVERY_STATUSES.RESERVED].includes(
      DELIVERY_STATUSES.ASSIGNED
    )
  );

  // Notification constants preserved and extended
  assert.equal(NOTIFICATION_TYPES.ORDER_DELIVERY_CREATED, "ORDER_DELIVERY_CREATED");
  assert.equal(NOTIFICATION_TYPES.ORDER_DISPATCHED, "ORDER_DISPATCHED");
  assert.equal(NOTIFICATION_TYPES.ORDER_COMPLETED, "ORDER_COMPLETED");
  assert.equal(NOTIFICATION_TYPES.ORDER_CANCELLED, "ORDER_CANCELLED");
  assert.equal(NOTIFICATION_TYPES.ORDER_SUBMITTED, "ORDER_SUBMITTED");
});

test("Stage 4.1 Order schema: backward compatibility, Delivery linkage, timestamps, reservation transfer metadata, and fulfillmentSummary validation", async () => {
  // 1. Existing-style Order without Stage 4 fields validates & defaults cleanly
  const legacyStyleOrder = await Order.create(buildBaseOrderPayload());
  assert.equal(legacyStyleOrder.linkedDelivery, null);
  assert.equal(legacyStyleOrder.linkedDeliveryReference, null);
  assert.equal(legacyStyleOrder.deliveryCreatedAt, null);
  assert.equal(legacyStyleOrder.dispatchedAt, null);
  assert.equal(legacyStyleOrder.completedAt, null);
  assert.equal(legacyStyleOrder.fulfillmentSummary, null);
  assert.equal(legacyStyleOrder.reservationMetadata.transferredAt, null);
  assert.equal(legacyStyleOrder.reservationMetadata.transferredToDelivery, null);
  assert.equal(legacyStyleOrder.totalPaise, 39000);

  // 2. Raw historical document lacking Stage 4 fields loads cleanly
  const rawOrderId = new mongoose.Types.ObjectId();
  const rawShopId = new mongoose.Types.ObjectId();
  const rawUserId = new mongoose.Types.ObjectId();
  const rawItemId = new mongoose.Types.ObjectId();
  const rawNow = new Date();
  await Order.collection.insertOne({
    _id: rawOrderId,
    orderReference: "ORD-2026-RAW01",
    shop: rawShopId,
    shopSnapshot: {
      shopName: "Raw Historical Shop",
      ownerName: "Raw Owner",
      phone: "+919811111111",
      address: "1 Old Rd",
      city: "Bengaluru",
    },
    shopkeeper: rawUserId,
    items: [
      {
        inventoryItem: rawItemId,
        itemName: "White Eggs",
        eggType: "WHITE_STD",
        packagingSnapshot: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
        requestedUnit: INVENTORY_UNITS.TRAYS,
        requestedQuantity: 1,
        baseEggs: 30,
        pricePerEggPaise: 600,
        priceSource: "CATALOG",
        unitPricePaise: 18000,
        lineTotalPaise: 18000,
      },
    ],
    totalBaseEggs: 30,
    currency: "INR",
    subtotalPaise: 18000,
    totalPaise: 18000,
    priceChecksum: "b".repeat(64),
    orderStatus: ORDER_STATUSES.APPROVED,
    reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
    reservationMetadata: {
      reservedAt: rawNow,
      operationKeyPrefix: `order:${rawOrderId.toString()}`,
    },
    submittedAt: rawNow,
    reviewDeadline: new Date(rawNow.getTime() + 86400000),
    createdBy: rawUserId,
  });

  const loadedRaw = await Order.findById(rawOrderId);
  assert.ok(loadedRaw);
  assert.equal(loadedRaw.linkedDelivery, null);
  assert.equal(loadedRaw.fulfillmentSummary, null);

  // 3. Linked Delivery, timestamps, reservation transfer metadata & valid fulfillmentSummary
  const linkedDelivery = await Delivery.create(buildBaseDeliveryPayload());
  const transferTime = new Date();
  const dispatchedTime = new Date(transferTime.getTime() + 60_000);
  const completedTime = new Date(transferTime.getTime() + 120_000);

  for (const [outcome, deliveredEggs, undeliveredEggs, damagedEggs, billablePaise] of [
    [ORDER_FULFILLMENT_OUTCOMES.FULL, 60, 0, 0, 39000],
    [ORDER_FULFILLMENT_OUTCOMES.PARTIAL, 45, 10, 5, 29250],
    [ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY, 0, 55, 5, 0],
  ]) {
    const delForOrder =
      outcome === ORDER_FULFILLMENT_OUTCOMES.FULL
        ? linkedDelivery
        : await Delivery.create(buildBaseDeliveryPayload());

    const orderWithFulfillment = await Order.create(
      buildBaseOrderPayload({
        orderStatus: ORDER_STATUSES.COMPLETED,
        reservationStatus: ORDER_RESERVATION_STATUSES.DISPATCHED,
        linkedDelivery: delForOrder._id,
        linkedDeliveryReference: `  ${delForOrder.deliveryReference.toLowerCase()} `,
        deliveryCreatedAt: transferTime,
        dispatchedAt: dispatchedTime,
        completedAt: completedTime,
        reservationMetadata: {
          reservedAt: transferTime,
          transferredAt: transferTime,
          transferredToDelivery: delForOrder._id,
          operationKeyPrefix: `order:${new mongoose.Types.ObjectId().toString()}`,
        },
        fulfillmentSummary: {
          outcome,
          dispatchedEggs: 60,
          deliveredEggs,
          undeliveredEggs,
          damagedEggs,
          billablePaise,
        },
      })
    );

    assert.equal(
      orderWithFulfillment.linkedDelivery.toString(),
      delForOrder._id.toString()
    );
    assert.equal(
      orderWithFulfillment.linkedDeliveryReference,
      delForOrder.deliveryReference
    );
    assert.equal(orderWithFulfillment.totalPaise, 39000);
    assert.equal(orderWithFulfillment.fulfillmentSummary.outcome, outcome);
    assert.equal(
      orderWithFulfillment.fulfillmentSummary.billablePaise,
      billablePaise
    );

    const populatedOrder = await Order.findById(orderWithFulfillment._id)
      .populate("linkedDelivery")
      .lean();
    assert.equal(
      populatedOrder.linkedDelivery.deliveryReference,
      delForOrder.deliveryReference
    );
  }

  // 4. Reject invalid fulfillment outcomes, negative integers, and non-integers
  const invalidOutcomeOrder = new Order(
    buildBaseOrderPayload({
      fulfillmentSummary: {
        outcome: "UNKNOWN_OUTCOME",
        dispatchedEggs: 60,
        deliveredEggs: 60,
        undeliveredEggs: 0,
        damagedEggs: 0,
        billablePaise: 39000,
      },
    })
  );
  await assert.rejects(invalidOutcomeOrder.validate(), /ValidationError|enum/);

  for (const qtyField of [
    "dispatchedEggs",
    "deliveredEggs",
    "undeliveredEggs",
    "damagedEggs",
    "billablePaise",
  ]) {
    for (const badVal of [-1, 12.5]) {
      const badOrder = new Order(
        buildBaseOrderPayload({
          fulfillmentSummary: {
            outcome: ORDER_FULFILLMENT_OUTCOMES.PARTIAL,
            dispatchedEggs: 60,
            deliveredEggs: 30,
            undeliveredEggs: 20,
            damagedEggs: 10,
            billablePaise: 19500,
            [qtyField]: badVal,
          },
        })
      );
      await assert.rejects(badOrder.validate(), /ValidationError/);
    }
  }
});

test("Stage 4.1 Delivery schema: sourceOrder ref, legacy null/missing compatibility, sourceOrderReference, requestFingerprint, and SHOP_CONTRACT priceSource", async () => {
  assert.equal(Delivery.schema.path("sourceOrder").options.ref, "Order");

  // 1. Legacy delivery with null sourceOrder
  const legacyNull = await Delivery.create(
    buildBaseDeliveryPayload({
      sourceOrder: null,
      sourceOrderReference: null,
      requestFingerprint: null,
    })
  );
  assert.equal(legacyNull.sourceOrder, null);
  assert.equal(legacyNull.sourceOrderReference, null);
  assert.equal(legacyNull.requestFingerprint, null);

  // 2. Legacy delivery with omitted Stage 4 fields
  const legacyOmitted = await Delivery.create(buildBaseDeliveryPayload());
  assert.equal(legacyOmitted.sourceOrder, null);
  assert.equal(legacyOmitted.sourceOrderReference, null);
  assert.equal(legacyOmitted.requestFingerprint, null);

  // 3. Order-originated delivery with SHOP_CONTRACT pricing & populated sourceOrder
  const orderDoc = await Order.create(buildBaseOrderPayload());
  const orderDelivery = await Delivery.create(
    buildBaseDeliveryPayload({
      sourceOrder: orderDoc._id,
      sourceOrderReference: `  ${orderDoc.orderReference.toLowerCase()} `,
      requestFingerprint: `  ${"f".repeat(64)} `,
      items: [
        {
          inventoryItem: orderDoc.items[0].inventoryItem,
          itemNameSnapshot: orderDoc.items[0].itemName,
          eggTypeSnapshot: orderDoc.items[0].eggType,
          gradeSnapshot: orderDoc.items[0].grade,
          requestedQuantity: orderDoc.items[0].requestedQuantity,
          requestedUnit: orderDoc.items[0].requestedUnit,
          conversionFactorUsed: 30,
          packagingSnapshot: orderDoc.items[0].packagingSnapshot,
          neededEggs: orderDoc.items[0].baseEggs,
          pricePerEggPaise: orderDoc.items[0].pricePerEggPaise,
          priceSource: PRICE_SOURCES.SHOP_CONTRACT,
        },
      ],
    })
  );

  assert.equal(orderDelivery.sourceOrder.toString(), orderDoc._id.toString());
  assert.equal(orderDelivery.sourceOrderReference, orderDoc.orderReference);
  assert.equal(orderDelivery.requestFingerprint, "f".repeat(64));
  assert.equal(orderDelivery.items[0].priceSource, PRICE_SOURCES.SHOP_CONTRACT);

  const populatedDelivery = await Delivery.findById(orderDelivery._id)
    .populate("sourceOrder")
    .lean();
  assert.equal(
    populatedDelivery.sourceOrder.orderReference,
    orderDoc.orderReference
  );

  // 4. Reject invalid sourceOrderReference / requestFingerprint lengths
  const tooLongRef = new Delivery(
    buildBaseDeliveryPayload({
      sourceOrderReference: "X".repeat(41),
    })
  );
  await assert.rejects(tooLongRef.validate(), /ValidationError/);

  const tooLongFingerprint = new Delivery(
    buildBaseDeliveryPayload({
      requestFingerprint: "a".repeat(129),
    })
  );
  await assert.rejects(tooLongFingerprint.validate(), /ValidationError/);
});
