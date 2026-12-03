// Dashboard cho CEO - backend toi gian
const express = require("express");
const axios = require("axios");
const crypto = require("crypto");
const http = require("http");

const app = express();
app.use(express.json());
app.use(express.static("public"));

const GATEWAY = process.env.GATEWAY_URL || "http://kong:8000";
const INTEGRATION_URL =
  process.env.INTEGRATION_URL || "http://integration-service:4000";
const RABBITMQ_API = process.env.RABBITMQ_API || "http://rabbitmq:15672/api";
const RABBITMQ_USER = process.env.RABBITMQ_USER || "guest";
const RABBITMQ_PASS = process.env.RABBITMQ_PASS || "guest";
const JWT_ISSUER = process.env.JWT_ISSUER || "ecommerce-web";
const JWT_SECRET = process.env.JWT_SECRET || "nhom2-SE445";

const CONTAINER_MAP = {
  wms: "mock-wms",
  tms: "mock-tms",
  crm: "mock-crm",
  payment: "mock-payment",
};

const SYS_ENDPOINTS = {
  wms: {},
  tms: {},
  crm: {
    pointsUrl:
      process.env.CRM_POINTS_URL ||
      "http://mock-crm:3003/api/v1/crm/_debug/points-log",
  },
  payment: {},
};

const manualState = {};
let lastKnownStock = 42;
let lastIdempotencyContext = null;

function createJwt() {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = { alg: "HS256", typ: "JWT" };
  const payload = { iss: JWT_ISSUER, exp: Math.floor(Date.now() / 1000) + 300 };
  const body = `${b64(header)}.${b64(payload)}`;
  const sig = crypto
    .createHmac("sha256", JWT_SECRET)
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${createJwt()}`, ...extra };
}

function rabbitAuthHeader() {
  const auth = Buffer.from(`${RABBITMQ_USER}:${RABBITMQ_PASS}`).toString(
    "base64",
  );
  return { Authorization: `Basic ${auth}` };
}

function dockerContainerAction(containerName, action) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: "/var/run/docker.sock",
        path: `/containers/${containerName}/${action}`,
        method: "POST",
      },
      (res) => {
        res.resume();
        if (res.statusCode === 204 || res.statusCode === 304) return resolve();
        reject(new Error(`Docker API tra ve ma ${res.statusCode}`));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function purgeAllRabbitQueues() {
  try {
    const { data } = await axios.get(`${RABBITMQ_API}/queues/%2F`, {
      headers: rabbitAuthHeader(),
      timeout: 5000,
    });
    const queues = Array.isArray(data)
      ? data.map((q) => q.name)
      : ["orders.dlq"];
    const results = [];
    for (const qName of queues) {
      try {
        await axios.delete(
          `${RABBITMQ_API}/queues/%2F/${encodeURIComponent(qName)}/contents`,
          { headers: rabbitAuthHeader(), timeout: 5000 },
        );
        results.push(`${qName}: purged`);
      } catch (e) {
        results.push(`${qName}: ${e.message}`);
      }
    }
    return results;
  } catch (err) {
    return [`rabbitmq queues: ${err.message}`];
  }
}

async function waitForIntegrationReady(maxWaitMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const r = await axios.get(`${INTEGRATION_URL}/health`, { timeout: 1500 });
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

async function fetchSku123Stock() {
  try {
    const { data } = await axios.get(
      `${GATEWAY}/api/v1/products/SKU123/stock`,
      {
        headers: authHeaders(),
        timeout: 5000,
      },
    );
    const val = data.availableStock ?? data.kha_dung ?? data.stock;
    if (typeof val === "number") {
      lastKnownStock = val;
      return val;
    }
    return lastKnownStock;
  } catch {
    return lastKnownStock;
  }
}

async function fetchCus001Points() {
  try {
    const { data } = await axios.get(SYS_ENDPOINTS.crm.pointsUrl, {
      timeout: 5000,
    });
    const items = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data)
        ? data
        : [];
    const found = [...items].reverse().find((x) => x.customerId === "CUS-001");
    if (found && typeof found.balance === "number") return found.balance;
    if (typeof data?.balance === "number") return data.balance;
    return 1250;
  } catch {
    return 1250;
  }
}

app.get("/api/summary", async (req, res) => {
  const [sku123Stock, cus001Points] = await Promise.all([
    fetchSku123Stock(),
    fetchCus001Points(),
  ]);

  let baseData = {
    legacySystems: { wms: "UP", tms: "UP", crm: "UP", payment: "UP" },
    orders: { total: 0, processing: 0 },
    dlqDepth: 0,
  };
  let stale = false;

  try {
    const { data } = await axios.get(`${GATEWAY}/api/v1/dashboard/summary`, {
      headers: authHeaders(),
      timeout: 8000,
    });
    if (data && typeof data === "object") {
      baseData = { ...baseData, ...data };
    }
  } catch {
    stale = true;
  }

  const legacySystems = {
    wms: "UP",
    tms: "UP",
    crm: "UP",
    payment: "UP",
    ...(baseData.legacySystems || {}),
    ...manualState,
  };

  res.json({
    ...baseData,
    stale,
    legacySystems,
    sku123Stock,
    cus001Points,
  });
});

app.post("/api/systems/:sys/toggle", async (req, res) => {
  const sys = (req.params.sys || "").toLowerCase();
  const container = CONTAINER_MAP[sys];
  if (!container) {
    return res
      .status(400)
      .json({ ok: false, error: `He thong khong hop le: ${sys}` });
  }

  const nextAction = req.body?.action === "stop" ? "stop" : "start";
  const nextState = nextAction === "stop" ? "DOWN" : "UP";

  try {
    await dockerContainerAction(container, nextAction);
    manualState[sys] = nextState;
    res.json({
      ok: true,
      system: sys.toUpperCase(),
      container,
      state: nextState,
      note: `Da ${nextAction === "stop" ? "tat" : "bat"} that container ${container}.`,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: `Khong goi duoc Docker de ${nextAction} ${container}`,
      detail: err.message,
    });
  }
});

app.post("/api/reset", async (req, res) => {
  const actions = [];
  lastKnownStock = 42;
  lastIdempotencyContext = null;

  await Promise.all(
    Object.values(CONTAINER_MAP).map(async (container) => {
      try {
        await dockerContainerAction(container, "restart");
        actions.push(`${container}: restarted`);
      } catch (err) {
        actions.push(`${container}: ${err.message}`);
      }
    }),
  );
  Object.keys(manualState).forEach((k) => delete manualState[k]);

  const queueResults = await purgeAllRabbitQueues();
  actions.push(...queueResults);

  try {
    await dockerContainerAction("integration-service", "restart");
    actions.push("integration-service: restarted");
  } catch (err) {
    actions.push(`integration-service: ${err.message}`);
  }

  const ready = await waitForIntegrationReady(15000);
  actions.push(`integration-service ready: ${ready}`);

  res.json({
    ok: true,
    message:
      "Da khoi dong lai toan bo dich vu va lam sach hang doi ve trang thai ban dau.",
    actions,
  });
});

app.get("/api/dlq", async (req, res) => {
  try {
    const { data } = await axios.post(
      `${RABBITMQ_API}/queues/%2F/orders.dlq/get`,
      { count: 10, ackmode: "ack_requeue_true", encoding: "auto" },
      { headers: rabbitAuthHeader(), timeout: 5000 },
    );
    const messages = (Array.isArray(data) ? data : []).map((m) => {
      let parsed = m.payload;
      try {
        parsed = JSON.parse(m.payload);
      } catch {}
      return {
        routingKey: m.routing_key,
        redelivered: m.redelivered,
        payload: parsed,
      };
    });
    res.json({ count: messages.length, messages });
  } catch (err) {
    res
      .status(502)
      .json({ error: "Khong doc duoc orders.dlq", detail: err.message });
  }
});

app.post("/api/dlq/replay", async (req, res) => {
  try {
    const { data } = await axios.post(
      `${INTEGRATION_URL}/api/v1/admin/dlq/replay`,
      req.body || {},
      { timeout: 15000 },
    );
    res.json({ ok: true, result: data });
  } catch (err) {
    const status = err.response?.status || 500;
    res
      .status(status)
      .json({ ok: false, error: err.response?.data || err.message });
  }
});

app.post("/api/ai/mapping", async (req, res) => {
  try {
    const { data } = await axios.post(
      `${GATEWAY}/api/v1/ai/mapping`,
      req.body,
      { headers: authHeaders(), timeout: 60000 },
    );
    res.json({ ok: true, result: data });
  } catch (err) {
    const status = err.response?.status || 500;
    res
      .status(status)
      .json({ ok: false, error: err.response?.data || err.message });
  }
});

app.post("/api/run/:scenario", async (req, res) => {
  const s = req.params.scenario;
  try {
    if (s === "stock") {
      const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, {
        headers: authHeaders(),
      });
      const val = r.data?.availableStock ?? r.data?.kha_dung ?? r.data?.stock;
      if (typeof val === "number") lastKnownStock = val;
      return res.json({ ok: true, status: r.status, result: r.data });
    }
    if (s === "order") {
      const r = await axios.post(
        `${GATEWAY}/api/v1/orders`,
        { customerId: "CUS-001", items: [{ sku: "SKU123", quantity: 2 }] },
        { headers: authHeaders() },
      );
      return res.json({ ok: true, status: r.status, result: r.data });
    }
    if (s === "kb3-same" || s === "kb3") {
      const idempotencyKey = `kb3-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      const payload = {
        customerId: "CUS-001",
        items: [{ sku: "SKU123", quantity: 1 }],
      };
      const first = await axios.post(`${GATEWAY}/api/v1/orders`, payload, {
        headers: authHeaders({ "Idempotency-Key": idempotencyKey }),
      });

      let secondStatus = 0;
      let secondData = null;
      try {
        const second = await axios.post(`${GATEWAY}/api/v1/orders`, payload, {
          headers: authHeaders({ "Idempotency-Key": idempotencyKey }),
        });
        secondStatus = second.status;
        secondData = second.data;
      } catch (e) {
        secondStatus = e.response?.status || 500;
        secondData = e.response?.data || e.message;
      }

      lastIdempotencyContext = {
        idempotencyKey,
        orderId: first.data?.orderId || null,
        payload,
      };

      const firstOrderId = first.data?.orderId || null;
      const secondOrderId = secondData?.orderId || null;

      return res.json({
        ok: true,
        status: first.status,
        result: {
          mode: "SAME_KEY_SAME_PAYLOAD",
          idempotencyKey,
          codes: [first.status, secondStatus],
          sameOrderId: Boolean(firstOrderId && firstOrderId === secondOrderId),
          first: { status: first.status, data: first.data },
          second: { status: secondStatus, data: secondData },
        },
      });
    }
    if (s === "kb3-conflict") {
      const idempotencyKey =
        req.body?.idempotencyKey ||
        lastIdempotencyContext?.idempotencyKey ||
        `kb3-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

      if (
        !lastIdempotencyContext ||
        lastIdempotencyContext.idempotencyKey !== idempotencyKey
      ) {
        const basePayload = {
          customerId: "CUS-001",
          items: [{ sku: "SKU123", quantity: 1 }],
        };
        const baseRes = await axios.post(
          `${GATEWAY}/api/v1/orders`,
          basePayload,
          {
            headers: authHeaders({ "Idempotency-Key": idempotencyKey }),
          },
        );
        lastIdempotencyContext = {
          idempotencyKey,
          orderId: baseRes.data?.orderId || null,
          payload: basePayload,
        };
      }

      const conflictingPayload = req.body?.payload || {
        customerId: "CUS-001",
        items: [{ sku: "SKU123", quantity: 2 }],
      };

      let conflictStatus = 0;
      let conflictData = null;
      try {
        const r = await axios.post(
          `${GATEWAY}/api/v1/orders`,
          conflictingPayload,
          { headers: authHeaders({ "Idempotency-Key": idempotencyKey }) },
        );
        conflictStatus = r.status;
        conflictData = r.data;
      } catch (e) {
        conflictStatus = e.response?.status || 500;
        conflictData = e.response?.data || e.message;
      }

      return res.json({
        ok: true,
        status: conflictStatus,
        result: {
          mode: "SAME_KEY_DIFFERENT_PAYLOAD",
          idempotencyKey,
          originalOrderId: lastIdempotencyContext.orderId,
          conflictingPayload,
          conflictStatus,
          conflictData,
        },
      });
    }
    if (s === "jwt-401") {
      const b64 = (obj) =>
        Buffer.from(JSON.stringify(obj)).toString("base64url");
      const header = { alg: "HS256", typ: "JWT" };
      const payload = {
        iss: JWT_ISSUER,
        exp: Math.floor(Date.now() / 1000) + 300,
      };
      const body = `${b64(header)}.${b64(payload)}`;
      const badSig = crypto
        .createHmac("sha256", "wrong-secret-for-demo")
        .update(body)
        .digest("base64url");
      const invalidToken = `${body}.${badSig}`;

      let status = 0;
      let data = null;
      try {
        const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, {
          headers: { Authorization: `Bearer ${invalidToken}` },
        });
        status = r.status;
        data = r.data;
      } catch (e) {
        status = e.response?.status || 500;
        data = e.response?.data || e.message;
      }

      return res.json({
        ok: true,
        status,
        result: {
          mode: "INVALID_JWT_SIGNATURE",
          expectedStatus: 401,
          actualStatus: status,
          response: data,
        },
      });
    }
    if (s === "jwt-200") {
      const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, {
        headers: authHeaders(),
      });
      const val = r.data?.availableStock ?? r.data?.kha_dung ?? r.data?.stock;
      if (typeof val === "number") lastKnownStock = val;
      return res.json({
        ok: true,
        status: r.status,
        result: {
          mode: "VALID_JWT_TOKEN",
          expectedStatus: 200,
          actualStatus: r.status,
          response: r.data,
        },
      });
    }
    if (s === "ratelimit") {
      const codes = [];
      for (let i = 0; i < 30; i++) {
        try {
          const r = await axios.get(`${GATEWAY}/api/v1/products/SKU123/stock`, {
            headers: authHeaders(),
          });
          codes.push(r.status);
        } catch (e) {
          codes.push(e.response?.status || 0);
        }
      }
      return res.json({
        ok: true,
        status: 200,
        result: { codes, so429: codes.filter((c) => c === 429).length },
      });
    }
    res.status(400).json({ error: "Kich ban khong hop le" });
  } catch (err) {
    res.status(err.response?.status || 500).json({
      ok: false,
      status: err.response?.status || 500,
      error: err.response?.data || err.message,
    });
  }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, "0.0.0.0", () =>
  console.log(`[dashboard] dang chay o cong ${PORT}`),
);
