// ============================================================
//  CAC CONSUMER - nghe su kien va lam viec cua minh
//  Chung chay SONG SONG, khong doi nhau.
// ============================================================

const systemApi = require('../system-api');
const orders = require('./orders');

const shippedOrders = new Set();

function maybeMarkCompleted(orderId) {
  const order = orders.getOrder(orderId);
  if (order && order.shipmentId && order.loyaltyPointsAwarded !== undefined) {
    orders.updateStatus(orderId, 'COMPLETED');
  }
}

async function registerAll(messaging) {
  // --- Consumer 1: TMS tao van don ---
  await messaging.consume('tms.order-created', 'order.created', async (data, event) => {
    // Chong trung ca theo eventId (tang messaging) va theo orderId (do TMS khong chong trung)
    if (shippedOrders.has(data.orderId)) {
      console.log(`[tms.order-created] don ${data.orderId} da co van don, bo qua`);
      return;
    }

    const shipment = await systemApi.createShipment(data.orderId, data.address, data.items);
    shippedOrders.add(data.orderId);
    orders.updateStatus(data.orderId, 'PROCESSING', {
      shipmentId: shipment.shipmentId,
      trackingNo: shipment.trackingNo,
      carrier: shipment.carrier
    });
    maybeMarkCompleted(data.orderId);
    messaging.markEventProcessed('tms.order-created', event.eventId);
  });

  // --- Consumer 2: CRM cong diem thuong ---
  await messaging.consume('crm.order-created', 'order.created', async (data, event) => {
    const totalQty = Array.isArray(data.items)
      ? data.items.reduce((sum, item) => sum + Number(item.qty ?? item.quantity ?? 0), 0)
      : 0;
    const points = Math.max(10, totalQty * 10);

    const loyalty = await systemApi.addLoyaltyPoints(data.customerId, points, data.orderId);
    orders.updateStatus(data.orderId, 'PROCESSING', {
      loyaltyPointsAwarded: points,
      customerPoints: loyalty.currentPoints,
      customerTier: loyalty.tier
    });
    maybeMarkCompleted(data.orderId);
    messaging.markEventProcessed('crm.order-created', event.eventId);
  });

  // --- Consumer 3: tuy chon - gui thong bao cho khach ---
  await messaging.consume('notify.order-created', 'order.created', async (data) => {
    console.log(`[notify] Da gui thong bao cho don ${data.orderId}`);
  });
}

module.exports = { registerAll };
