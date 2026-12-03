// ============================================================
//  TANG 2 - PROCESS API
//  Day la noi chua LOGIC NGHIEP VU.
//  No goi nhieu System API o tang duoi de hoan thanh mot nghiep vu.
// ============================================================

const systemApi = require("../system-api");
const messaging = require("../messaging");
const crypto = require("crypto");

// Luu tam trong bo nho. TODO: chuyen sang PostgreSQL o CS03.
const orders = new Map(); // orderId -> don hang
const idempotencyKeys = new Map(); // key -> { orderId, payloadHash }

function computeOrderFingerprint(customerId, normalizedItems) {
  const canonical = JSON.stringify({
    customerId: String(customerId || ""),
    items: normalizedItems.map((i) => ({ sku: i.sku, qty: i.qty })),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new systemApi.SystemApiError(
      "VALIDATION_ERROR",
      "Danh sach items khong hop le",
      400,
      { items },
    );
  }
  return items.map((item) => {
    const qty = Number(item.quantity ?? item.qty);
    if (!item.sku || !Number.isInteger(qty) || qty <= 0) {
      throw new systemApi.SystemApiError(
        "VALIDATION_ERROR",
        "Moi item can co sku hop le va so luong nguyen duong",
        400,
        { item },
      );
    }
    return { sku: item.sku, qty };
  });
}

/**
 * Tra ton kho - luong DONG BO.
 * Khach dang doi nen phai tra ket qua ngay.
 */
async function checkStock(sku) {
  return systemApi.getStock(sku);
}

/**
 * Tao don hang - luong BAT DONG BO.
 *
 * Y tuong: kiem ton kho dong bo (nhanh), luu don, phat su kien,
 * roi TRA LOI KHACH NGAY. Cac viec con lai (tao van don, cong diem)
 * do consumer lam o phia sau.
 *
 * TODO: hoan thien ham nay - day la Scenario 1
 */
async function createOrder({
  customerId,
  items,
  address,
  idempotencyKey,
  correlationId,
}) {
  const normalizedItems = normalizeItems(items);
  const payloadHash = computeOrderFingerprint(customerId, normalizedItems);

  // --- Buoc 1: chong trung (Scenario 3) ---
  if (idempotencyKey && idempotencyKeys.has(idempotencyKey)) {
    const record = idempotencyKeys.get(idempotencyKey);
    const existingId = typeof record === "string" ? record : record.orderId;
    const existingHash = typeof record === "string" ? null : record.payloadHash;

    if (existingHash && existingHash !== payloadHash) {
      throw new systemApi.SystemApiError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key da duoc su dung cho mot noi dung don hang khac",
        409,
        { idempotencyKey, orderId: existingId },
      );
    }

    const existingOrder = orders.get(existingId);
    if (existingOrder) return existingOrder;
  }

  // --- Buoc 2: kiem ton kho dong bo ---
  for (const item of normalizedItems) {
    const stock = await systemApi.getStock(item.sku);
    if (stock.availableStock < item.qty) {
      throw new systemApi.SystemApiError(
        "INSUFFICIENT_STOCK",
        `Khong du ton kho cho san pham ${item.sku} (con ${stock.availableStock}, yeu cau ${item.qty})`,
        409,
        {
          sku: item.sku,
          availableStock: stock.availableStock,
          requested: item.qty,
        },
      );
    }
  }

  // --- Buoc 3: giu hang va luu don voi trang thai PROCESSING ---
  const orderId = "ORD-" + crypto.randomBytes(4).toString("hex").toUpperCase();
  const reservations = [];
  try {
    for (const item of normalizedItems) {
      const rsv = await systemApi.reserveStock(item.sku, item.qty, orderId);
      reservations.push(rsv);
    }
  } catch (err) {
    // Hoan tac cac ma giu hang da tao neu mot item sau bi loi
    await Promise.allSettled(
      reservations.map((r) => systemApi.releaseStock(r.reservationId)),
    );
    throw err;
  }

  const shippingAddress = address || "123 Nguyen Van Linh, Da Nang";
  const order = {
    orderId,
    customerId,
    items: normalizedItems,
    address: shippingAddress,
    reservations,
    status: "PROCESSING",
    createdAt: new Date().toISOString(),
  };
  orders.set(orderId, order);
  if (idempotencyKey) {
    idempotencyKeys.set(idempotencyKey, { orderId, payloadHash });
  }

  // --- Buoc 4: phat su kien roi tra loi ngay ---
  await messaging.publish(
    "order.created",
    {
      orderId,
      customerId,
      items: normalizedItems,
      address: shippingAddress,
    },
    correlationId,
  );

  return order;
}

function getOrder(orderId) {
  return orders.get(orderId) || null;
}

function updateStatus(orderId, status, extra = {}) {
  const o = orders.get(orderId);
  if (!o) return null;
  Object.assign(o, { status, updatedAt: new Date().toISOString() }, extra);
  return o;
}

function allOrders() {
  return [...orders.values()];
}

module.exports = { checkStock, createOrder, getOrder, updateStatus, allOrders };
