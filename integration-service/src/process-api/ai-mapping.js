const axios = require("axios");
const { SystemApiError } = require("../system-api");

const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 60000);

function isEmptyLike(val) {
  if (val === null || val === undefined) return true;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    return s === "" || s === "null" || s === "undefined" || s === "n/a";
  }
  return false;
}

function normalizeDateToIso(val) {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  if (typeof val !== "string") return null;

  const trimmed = val.trim();
  if (!trimmed) return null;

  // Ho tro dinh dang DD/MM/YYYY hoac DD-MM-YYYY (vd: 15/09/2026)
  const dmyMatch = trimmed.match(
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?$/,
  );
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    const timePart = dmyMatch[4] || "00:00:00";
    const isoCandidate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${timePart}Z`;
    const d = new Date(isoCandidate);
    if (
      !Number.isNaN(d.getTime()) &&
      d.getUTCMonth() + 1 === month &&
      d.getUTCDate() === day
    ) {
      return d.toISOString();
    }
  }

  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function extractFallbackSoldAt(rawInput) {
  let obj = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const rawDate =
    obj.soldAt ?? obj.sold_at ?? obj.NGAY_BAN ?? obj.ngay_ban ?? obj.date;
  if (isEmptyLike(rawDate)) return null;

  const str = String(rawDate).trim();
  const normalizedTz = str.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  return normalizeDateToIso(normalizedTz) || normalizeDateToIso(str);
}

function buildPrompt(rawInput) {
  const serialized =
    typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
  return [
    "Chuyen du lieu giao dich POS cu sau day sang JSON theo Canonical Data Model.",
    "Chi tra ve DUY NHAT mot JSON object hop le, khong giai thich, khong markdown.",
    "Quy tac:",
    '- Khong tu suy dien hoac copy gia tri truong nay sang truong khac. Neu input thuc su khong co thong tin thi tra ve JSON null (KHONG tra ve chuoi "null").',
    '- "sku": string (ma san pham, bat buoc)',
    '- "name": string | null (ten san pham; neu input khong co ten san pham thi tra ve JSON null, KHONG dung sku)',
    '- "quantity": number (so luong nguyen duong > 0)',
    '- "unitPrice": number | null (don gia VND dang so nguyen, bo dau cham/phay ngan cach ngan; cac truong nhu GIABAN, GiaBan, gia_ban, price_vnd, price deu anh xa vao unitPrice)',
    '- "soldAt": string | null (ngay ban chuan ISO-8601 neu input co ngay nhu NGAY_BAN hoac sold_at; neu khong co ngay thi tra ve JSON null)',
    `Du lieu dau vao: ${serialized}`,
  ].join("\n");
}

function extractJson(text) {
  if (typeof text !== "string") throw new Error("Phan hoi AI khong phai chuoi");
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

/**
 * Kiem tra va chuan hoa ket qua AI tra ve truoc khi su dung.
 * AI hay tra thieu truong hoac sai kieu (vi du quantity la chuoi "2", gia la "1.250.000").
 */
function validateMappedRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new SystemApiError(
      "AI_INVALID_OUTPUT",
      "Ket qua AI khong phai JSON object",
      422,
    );
  }

  const sku = !isEmptyLike(record.sku) ? String(record.sku).trim() : "";
  if (!sku) {
    throw new SystemApiError(
      "AI_INVALID_OUTPUT",
      "Ket qua AI thieu truong sku hop le",
      422,
      { record },
    );
  }

  const rawQty = isEmptyLike(record.quantity) ? NaN : record.quantity;
  const qty = Number(rawQty);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new SystemApiError(
      "AI_INVALID_OUTPUT",
      "Truong quantity phai la so nguyen duong",
      422,
      { record },
    );
  }

  let unitPrice = null;
  if (!isEmptyLike(record.unitPrice)) {
    const parsedPrice =
      typeof record.unitPrice === "string"
        ? Number(
            record.unitPrice
              .replace(/\./g, "")
              .replace(/,/g, "")
              .replace(/[^\d.-]/g, ""),
          )
        : Number(record.unitPrice);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      throw new SystemApiError(
        "AI_INVALID_OUTPUT",
        "Truong unitPrice khong hop le",
        422,
        { record },
      );
    }
    unitPrice = Math.round(parsedPrice);
  }

  let soldAt = null;
  if (!isEmptyLike(record.soldAt)) {
    const isoDate = normalizeDateToIso(record.soldAt);
    if (!isoDate) {
      throw new SystemApiError(
        "AI_INVALID_OUTPUT",
        "Truong soldAt khong phai ngay hop le",
        422,
        { record },
      );
    }
    soldAt = isoDate;
  }

  const name = !isEmptyLike(record.name) ? String(record.name).trim() : null;

  return { sku, name, quantity: qty, unitPrice, soldAt };
}

async function callOpenAI(prompt) {
  const { data } = await axios.post(
    "https://api.openai.com/v1/chat/completions",
    {
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      temperature: 0,
      messages: [
        { role: "system", content: "You output strictly valid JSON." },
        { role: "user", content: prompt },
      ],
    },
    {
      timeout: AI_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
    },
  );
  return data.choices?.[0]?.message?.content || "";
}

async function callGemini(prompt) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const { data } = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    },
    {
      timeout: AI_TIMEOUT_MS,
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
    },
  );
  const parts = data.candidates?.[0]?.content?.parts || [];
  return (parts.find((p) => !p.thought && p.text) || parts[0])?.text || "";
}

async function callOllama(prompt) {
  const baseUrl = process.env.OLLAMA_URL || "http://host.docker.internal:11434";
  const { data } = await axios.post(
    `${baseUrl}/api/generate`,
    {
      model: process.env.OLLAMA_MODEL || "llama3.2",
      prompt,
      stream: false,
      format: "json",
      options: {
        temperature: 0,
      },
    },
    { timeout: AI_TIMEOUT_MS },
  );
  return data.response || "";
}

async function mapLegacyPosData(rawInput) {
  if (
    rawInput === undefined ||
    rawInput === null ||
    rawInput === "" ||
    (typeof rawInput === "object" &&
      !Array.isArray(rawInput) &&
      Object.keys(rawInput).length === 0)
  ) {
    throw new SystemApiError(
      "VALIDATION_ERROR",
      "Can cung cap du lieu POS dau vao (rawData)",
      400,
    );
  }

  const prompt = buildPrompt(rawInput);
  let rawAiText;
  let provider;

  try {
    if (process.env.GEMINI_API_KEY) {
      provider = "gemini";
      rawAiText = await callGemini(prompt);
    } else if (process.env.OPENAI_API_KEY) {
      provider = "openai";
      rawAiText = await callOpenAI(prompt);
    } else {
      provider = "ollama";
      rawAiText = await callOllama(prompt);
    }
  } catch (err) {
    throw new SystemApiError(
      "AI_UNAVAILABLE",
      `Khong goi duoc dich vu AI (${provider}): ${err.message}`,
      503,
      { provider },
    );
  }

  let parsed;
  try {
    parsed = extractJson(rawAiText);
  } catch (err) {
    throw new SystemApiError(
      "AI_INVALID_OUTPUT",
      "AI tra ve khong phai JSON hop le",
      422,
      { rawAiText },
    );
  }

  const normalized = validateMappedRecord(parsed);

  if (!normalized.soldAt) {
    const fallbackSoldAt = extractFallbackSoldAt(rawInput);
    if (fallbackSoldAt) {
      normalized.soldAt = fallbackSoldAt;
    }
  }

  return { provider, mapped: normalized };
}

module.exports = { mapLegacyPosData, validateMappedRecord, extractJson };
