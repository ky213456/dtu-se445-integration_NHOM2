const axios = require('axios');
const { SystemApiError } = require('../system-api');

const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 15000);

function buildPrompt(rawInput) {
  const serialized = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
  return [
    'Chuyen du lieu giao dich POS cu sau day sang JSON theo Canonical Data Model.',
    'Chi tra ve DUY NHAT mot JSON object hop le, khong giai thich them, voi cac truong:',
    '- "sku": string (ma san pham, bat buoc, vi du "SKU123")',
    '- "name": string | null (ten san pham, neu khong co thi null)',
    '- "quantity": number (so luong nguyen duong, > 0)',
    '- "unitPrice": number | null (don gia VND dang so nguyen, bo dau cham phan cach ngan, neu khong co thi null)',
    '- "soldAt": string | null (ngay ban theo chuan ISO-8601, neu khong co thi null)',
    `Du lieu dau vao: ${serialized}`
  ].join('\n');
}

function extractJson(text) {
  if (typeof text !== 'string') throw new Error('Phan hoi AI khong phai chuoi');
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
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new SystemApiError('AI_INVALID_OUTPUT', 'Ket qua AI khong phai JSON object', 422);
  }

  const sku = typeof record.sku === 'string' ? record.sku.trim() : '';
  if (!sku) {
    throw new SystemApiError('AI_INVALID_OUTPUT', 'Ket qua AI thieu truong sku hop le', 422, { record });
  }

  const qty = Number(record.quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new SystemApiError('AI_INVALID_OUTPUT', 'Truong quantity phai la so nguyen duong', 422, { record });
  }

  let unitPrice = null;
  if (record.unitPrice !== null && record.unitPrice !== undefined && record.unitPrice !== '') {
    const parsedPrice = typeof record.unitPrice === 'string'
      ? Number(record.unitPrice.replace(/\./g, '').replace(/,/g, ''))
      : Number(record.unitPrice);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      throw new SystemApiError('AI_INVALID_OUTPUT', 'Truong unitPrice khong hop le', 422, { record });
    }
    unitPrice = parsedPrice;
  }

  let soldAt = null;
  if (record.soldAt !== null && record.soldAt !== undefined && record.soldAt !== '') {
    const d = new Date(record.soldAt);
    if (Number.isNaN(d.getTime())) {
      throw new SystemApiError('AI_INVALID_OUTPUT', 'Truong soldAt khong phai ngay hop le', 422, { record });
    }
    soldAt = d.toISOString();
  }

  const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : null;

  return { sku, name, quantity: qty, unitPrice, soldAt };
}

async function callOpenAI(prompt) {
  const { data } = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    {
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      temperature: 0,
      messages: [
        { role: 'system', content: 'You output strictly valid JSON.' },
        { role: 'user', content: prompt }
      ]
    },
    {
      timeout: AI_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      }
    }
  );
  return data.choices?.[0]?.message?.content || '';
}

async function callOllama(prompt) {
  const baseUrl = process.env.OLLAMA_URL || 'http://host.docker.internal:11434';
  const { data } = await axios.post(
    `${baseUrl}/api/generate`,
    {
      model: process.env.OLLAMA_MODEL || 'llama3.2',
      prompt,
      stream: false,
      format: 'json'
    },
    { timeout: AI_TIMEOUT_MS }
  );
  return data.response || '';
}

async function mapLegacyPosData(rawInput) {
  if (rawInput === undefined || rawInput === null || rawInput === '' ||
      (typeof rawInput === 'object' && !Array.isArray(rawInput) && Object.keys(rawInput).length === 0)) {
    throw new SystemApiError('VALIDATION_ERROR', 'Can cung cap du lieu POS dau vao (rawData)', 400);
  }

  const prompt = buildPrompt(rawInput);
  let rawAiText;
  let provider;

  try {
    if (process.env.OPENAI_API_KEY) {
      provider = 'openai';
      rawAiText = await callOpenAI(prompt);
    } else {
      provider = 'ollama';
      rawAiText = await callOllama(prompt);
    }
  } catch (err) {
    throw new SystemApiError(
      'AI_UNAVAILABLE',
      `Khong goi duoc dich vu AI (${provider}): ${err.message}`,
      503,
      { provider }
    );
  }

  let parsed;
  try {
    parsed = extractJson(rawAiText);
  } catch (err) {
    throw new SystemApiError('AI_INVALID_OUTPUT', 'AI tra ve khong phai JSON hop le', 422, { rawAiText });
  }

  const normalized = validateMappedRecord(parsed);
  return { provider, mapped: normalized };
}

module.exports = { mapLegacyPosData, validateMappedRecord, extractJson };
