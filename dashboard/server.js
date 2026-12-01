// Dashboard cho CEO - backend toi gian
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const GATEWAY = process.env.GATEWAY_URL || 'http://kong:8000';
const RABBITMQ_API = process.env.RABBITMQ_API || 'http://rabbitmq:15672/api';
const RABBITMQ_USER = process.env.RABBITMQ_USER || 'guest';
const RABBITMQ_PASS = process.env.RABBITMQ_PASS || 'guest';
const JWT_ISSUER = process.env.JWT_ISSUER || 'ecommerce-web';
const JWT_SECRET = process.env.JWT_SECRET || 'doi-thanh-chuoi-bi-mat-cua-nhom';

function createJwt() {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { iss: JWT_ISSUER, exp: Math.floor(Date.now() / 1000) + 300 };
  const body = `${b64(header)}.${b64(payload)}`;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function authHeaders() {
  return { Authorization: `Bearer ${createJwt()}` };
}

// Lay tom tat tu Integration Service, di qua Gateway
app.get('/api/summary', async (req, res) => {
  try {
    const { data } = await axios.get(`${GATEWAY}/api/v1/dashboard/summary`, {
      headers: authHeaders(),
      timeout: 4000
    });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: 'Khong goi duoc Integration Service', detail: err.message });
  }
});

// Xem noi dung tin nhan trong Dead Letter Queue (orders.dlq) ma khong xoa khoi hang doi
app.get('/api/dlq', async (req, res) => {
  try {
    const auth = Buffer.from(`${RABBITMQ_USER}:${RABBITMQ_PASS}`).toString('base64');
    const { data } = await axios.post(
      `${RABBITMQ_API}/queues/%2F/orders.dlq/get`,
      { count: 10, ackmode: 'ack_requeue_true', encoding: 'auto' },
      { headers: { Authorization: `Basic ${auth}` }, timeout: 4000 }
    );
    const messages = (Array.isArray(data) ? data : []).map((m) => {
      let parsed = m.payload;
      try { parsed = JSON.parse(m.payload); } catch {}
      return {
        routingKey: m.routing_key,
        redelivered: m.redelivered,
        payload: parsed
      };
    });
    res.json({ count: messages.length, messages });
  } catch (err) {
    res.status(502).json({ error: 'Khong doc duoc orders.dlq', detail: err.message });
  }
});

// Goi AI anh xa du lieu POS cu qua Gateway
app.post('/api/ai/mapping', async (req, res) => {
  try {
    const { data } = await axios.post(
      `${GATEWAY}/api/v1/ai/mapping`,
      req.body,
      { headers: authHeaders(), timeout: 20000 }
    );
    res.json({ ok: true, result: data });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ ok: false, error: err.response?.data || err.message });
  }
});

// Nut "Chay kich ban" tren giao dien goi vao day
app.post('/api/run/:scenario', async (req, res) => {
  const s = req.params.scenario;
  try {
    if (s === 'stock') {
      const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, { headers: authHeaders() });
      return res.json({ ok: true, status: r.status, result: r.data });
    }
    if (s === 'order') {
      const r = await axios.post(
        `${GATEWAY}/api/v1/orders`,
        { customerId: 'CUS-001', items: [{ sku: 'SKU123', quantity: 2 }] },
        { headers: authHeaders() }
      );
      return res.json({ ok: true, status: r.status, result: r.data });
    }
    if (s === 'ratelimit') {
      const codes = [];
      for (let i = 0; i < 30; i++) {
        try {
          const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, { headers: authHeaders() });
          codes.push(r.status);
        } catch (e) { codes.push(e.response?.status || 0); }
      }
      return res.json({ ok: true, status: 200, result: { codes, so429: codes.filter(c => c === 429).length } });
    }
    res.status(400).json({ error: 'Kich ban khong hop le' });
  } catch (err) {
    res.status(err.response?.status || 500).json({ ok: false, status: err.response?.status || 500, error: err.response?.data || err.message });
  }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => console.log(`[dashboard] dang chay o cong ${PORT}`));
