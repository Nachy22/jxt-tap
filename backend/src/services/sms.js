// SMS downlink for conductors. Congestion/incident/full alerts are sent as
// 160-character messages over a pluggable SMS gateway. A mock console/log
// driver is used when DEMO_MODE is on; otherwise set SMS_GATEWAY_URL.

const pool = require('../db');
const realtime = require('../realtime');
const { demoMode } = require('../middleware/auth');

const SMS_MAX_LENGTH = 160;
const KIND_LABELS = { incident: 'Incident', congestion: 'Congestion', full: 'Full bus' };
const SMS_STATUSES = ['queued', 'sent', 'delivered', 'failed'];

const DAILY_PER_DEVICE = Number(process.env.SMS_DAILY_MAX_PER_DEVICE || 18);
const DAILY_TOTAL = Number(process.env.SMS_DAILY_MAX_TOTAL || 500);
const DEVICE_PER_MINUTE = Number(process.env.SMS_DEVICE_RATE_PER_MINUTE || 6);
const DAILY_SPEND_CAP = Number(process.env.SMS_DAILY_SPEND_CAP || 5); // in SMS currency units
const COST_PER_MESSAGE = Number(process.env.SMS_ESTIMATED_COST || 0.01);
const MAX_RETRIES = Number(process.env.SMS_MAX_RETRIES || 2);
const CONGESTION_DAILY_PER_BUS = Number(process.env.SMS_CONGESTION_DAILY_PER_BUS || 5);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const formatAlertId = id => `A-${String(id).padStart(4, '0')}`;

function truncate(text, max = SMS_MAX_LENGTH) {
  const value = String(text || '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 3).trimEnd()}...`.slice(0, max);
}

function smsBodyForAlert(alert) {
  if (alert.smsMessage) return truncate(String(alert.smsMessage));
  const kind = KIND_LABELS[alert.kind] || 'Alert';
  const location = alert.segmentId ? ` ${alert.segmentId}` : '';
  return truncate(`[JxtTap] ${kind}${location}: ${alert.message}`);
}

function maskPhone(phone) {
  const value = String(phone || '');
  if (value.length < 4) return '••••';
  return `${value.slice(0, 3)}••••${value.slice(-2)}`;
}

function routeIdString(routeId) {
  return String(routeId || '');
}

// --- provider adapters ------------------------------------------------------

async function sendViaConsoleMock(to, message) {
  const providerMessageId = `mock-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // eslint-disable-next-line no-console
  console.log(`[SMS MOCK queued->sent] to=${to} len=${message.length}`);
  // eslint-disable-next-line no-console
  console.log(`[SMS MOCK body] ${message}`);
  return { providerMessageId, status: 'sent' };
}

async function sendViaWebhook(to, message) {
  const url = process.env.SMS_GATEWAY_URL;
  if (!url) {
    const err = new Error('No SMS gateway configured (SMS_GATEWAY_URL)');
    err.permanent = true;
    throw err;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (process.env.SMS_GATEWAY_API_KEY) {
    headers.Authorization = `Bearer ${process.env.SMS_GATEWAY_API_KEY}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      to,
      message,
      body: message,
      from: process.env.SMS_FROM_NUMBER || undefined,
    }),
  });

  const raw = await response.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(`SMS gateway returned ${response.status}`);
  }

  const providerMessageId = data.providerMessageId || data.messageId || data.message_id || data.id || data.sid;
  if (!providerMessageId) {
    throw new Error('SMS gateway response had no provider message id');
  }
  return { providerMessageId, status: data.status === 'delivered' ? 'delivered' : 'sent' };
}

function envValue(...names) {
  for (const name of names) {
    if (process.env[name]) return process.env[name];
  }
  return null;
}

async function sendViaEthioTelecomDirect(to, message) {
  const url = envValue(
    'ETHIO_TELECOM_DIRECT_URL',
    'ETHIO_TELECOM_DIRECT_BASE_URL',
    'ETHIO_TELECOM_DIRECT_ENDPOINT',
  );
  if (!url) {
    const err = new Error('No Ethio Telecom Direct Bulk SMS endpoint configured (ETHIO_TELECOM_DIRECT_BASE_URL)');
    err.permanent = true;
    throw err;
  }

  const headers = { 'Content-Type': 'application/json' };
  const apiKey = envValue('ETHIO_TELECOM_DIRECT_API_KEY', 'ETHIO_TELECOM_DIRECT_TOKEN');
  const apiKeyHeader = process.env.ETHIO_TELECOM_DIRECT_API_KEY_HEADER || 'Authorization';
  if (apiKey) {
    const scheme = process.env.ETHIO_TELECOM_DIRECT_AUTH_SCHEME ?? 'Bearer';
    headers[apiKeyHeader] = apiKeyHeader.toLowerCase() === 'authorization' && scheme
      ? `${scheme} ${apiKey}`
      : apiKey;
  }

  const username = envValue('ETHIO_TELECOM_DIRECT_USERNAME', 'ETHIO_TELECOM_DIRECT_USER');
  const password = process.env.ETHIO_TELECOM_DIRECT_PASSWORD;
  if (username && password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  const recipientField = process.env.ETHIO_TELECOM_DIRECT_RECIPIENT_FIELD || 'to';
  const messageField = process.env.ETHIO_TELECOM_DIRECT_MESSAGE_FIELD || 'message';
  const senderField = process.env.ETHIO_TELECOM_DIRECT_SENDER_FIELD || 'sender';
  const payload = {
    [recipientField]: to,
    [messageField]: message,
  };
  const sender = envValue('ETHIO_TELECOM_DIRECT_SENDER', 'ETHIO_TELECOM_DIRECT_SENDER_ID', 'SMS_FROM_NUMBER');
  if (sender) payload[senderField] = sender;

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const raw = await response.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(`Ethio Telecom Direct Bulk SMS returned ${response.status}`);
  }
  if (data.success === false || data.ok === false || data.status === 'failed' || data.status === 'error') {
    throw new Error(`Ethio Telecom Direct Bulk SMS rejected message${data.error ? `: ${data.error}` : ''}`);
  }

  const providerMessageId =
    data.providerMessageId ??
    data.messageId ??
    data.message_id ??
    data.id ??
    data.sid ??
    data.reference ??
    data.referenceId ??
    data.reference_id ??
    data.requestId ??
    data.request_id ??
    data.transactionId ??
    data.transaction_id ??
    null;
  return { providerMessageId, status: data.status === 'delivered' ? 'delivered' : 'sent' };
}

async function sendSms(to, message) {
  if (process.env.SMS_MODE === 'mock' || demoMode()) return sendViaConsoleMock(to, message);
  const provider = String(envValue('SMS_PROVIDER', 'SMS_GATEWAY_PROVIDER', 'SMS_MODE') || 'webhook').toLowerCase();
  if (['ethio-telecom-direct', 'ethiotelecom-direct', 'ethio_telecom_direct', 'ethio-telecom', 'ethiotelecom'].includes(provider)) {
    return sendViaEthioTelecomDirect(to, message);
  }
  return sendViaWebhook(to, message);
}

// --- caps -------------------------------------------------------------------

async function checkCaps(deviceId, { congestion = false } = {}) {
  const result = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE s.device_id = $1 AND s.created_at::date = CURRENT_DATE) AS device_daily,
       COUNT(*) FILTER (WHERE s.created_at::date = CURRENT_DATE) AS total_daily,
       COUNT(*) FILTER (WHERE s.device_id = $1 AND s.created_at > now() - interval '1 minute') AS device_minute,
       COUNT(*) FILTER (WHERE s.created_at::date = CURRENT_DATE AND s.status IN ('sent','delivered')) AS sent_daily,
       COUNT(*) FILTER (
         WHERE s.device_id = $1 AND s.created_at::date = CURRENT_DATE AND a.kind = 'congestion'
       ) AS congestion_daily
     FROM sms_messages s
     LEFT JOIN alerts a ON a.id = s.alert_id`,
    [deviceId],
  );
  const counts = result.rows[0] || {};

  if (Number(counts.device_daily) >= DAILY_PER_DEVICE) return 'daily per-device SMS cap reached';
  if (Number(counts.total_daily) >= DAILY_TOTAL) return 'daily total SMS cap reached';
  if (Number(counts.device_minute) >= DEVICE_PER_MINUTE) return 'SMS rate limit reached';
  if (congestion && Number(counts.congestion_daily) >= CONGESTION_DAILY_PER_BUS) return 'daily congestion SMS cap reached';
  if (DAILY_SPEND_CAP > 0 && Number(counts.sent_daily) * COST_PER_MESSAGE >= DAILY_SPEND_CAP) {
    return 'daily SMS spend cap reached';
  }
  return null;
}

// --- log + status ------------------------------------------------------------

async function insertSmsRow({ alertId, deviceId, toNumber, message }) {
  const result = await pool.query(
    `INSERT INTO sms_messages (alert_id, device_id, to_number, message, status)
     VALUES ($1, $2, $3, $4, 'queued')
     RETURNING id`,
    [alertId, deviceId, toNumber, message],
  );
  return result.rows[0].id;
}

async function logFailed({ alertId, deviceId, toNumber, message, error }) {
  const result = await pool.query(
    `INSERT INTO sms_messages (alert_id, device_id, to_number, message, status, error, failed_at, updated_at)
     VALUES ($1, $2, $3, $4, 'failed', $5, now(), now())
     RETURNING id`,
    [alertId, deviceId, toNumber, message, String(error)],
  );
  pushLogUpdate(result.rows[0].id);
  return result.rows[0].id;
}

async function markSent(id, providerMessageId, status = 'sent') {
  let sql = `UPDATE sms_messages
             SET status = $2, provider_message_id = $3,
                 sent_at = COALESCE(sent_at, now()),
                 updated_at = now()`;
  if (status === 'delivered') sql += `, delivered_at = COALESCE(delivered_at, now())`;
  sql += ` WHERE id = $1`;
  await pool.query(sql, [id, status, providerMessageId]);
  pushLogUpdate(id);
}

async function markFailed(id, error) {
  await pool.query(
    `UPDATE sms_messages
     SET status = 'failed', error = $2, failed_at = now(), updated_at = now()
     WHERE id = $1`,
    [id, String(error)],
  );
  pushLogUpdate(id);
}

async function bumpRetry(id, error) {
  await pool.query(
    `UPDATE sms_messages SET retry_count = retry_count + 1, error = $2, updated_at = now() WHERE id = $1`,
    [id, String(error)],
  );
}

function pushLogUpdate(id) {
  try {
    realtime.toDashboards('sms:log', { id });
  } catch {
    /* dashboards just re-fetch */
  }
}

// Delivery receipts from the SMS gateway.
async function applyReceipt({ providerMessageId, status, timestamp, error, receipt }) {
  if (!SMS_STATUSES.includes(status)) {
    const err = new Error(`status must be one of ${SMS_STATUSES.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  if (!providerMessageId) {
    const err = new Error('providerMessageId is required');
    err.statusCode = 400;
    throw err;
  }

  const at = timestamp ? new Date(timestamp) : new Date();
  const receiptAt = Number.isNaN(at.getTime()) ? new Date() : at;

  // Never move a delivered message backwards.
  const current = await pool.query(
    `SELECT status FROM sms_messages WHERE provider_message_id = $1`,
    [providerMessageId],
  );
  if (current.rows.length === 0) return { matched: false };

  const currentStatus = current.rows[0].status;
  if (currentStatus === 'delivered' && status !== 'delivered') return { matched: true, skipped: true };
  if (currentStatus === 'failed' && status === 'sent') return { matched: true, skipped: true };

  let sql = `UPDATE sms_messages SET status = $2, updated_at = $3`;
  const params = [providerMessageId, status, receiptAt];

  if (status === 'sent' || status === 'delivered') sql += `, sent_at = COALESCE(sent_at, $3)`;
  if (status === 'delivered') sql += `, delivered_at = $3`;
  if (status === 'failed') {
    sql += `, failed_at = $3`;
    params.push(error || null);
    sql += `, error = $${params.length}`;
  }
  if (receipt) {
    params.push(JSON.stringify(receipt));
    sql += `, provider_receipt = $${params.length}`;
  }
  sql += ` WHERE provider_message_id = $1`;

  await pool.query(sql, params);
  const row = await pool.query(`SELECT id FROM sms_messages WHERE provider_message_id = $1`, [providerMessageId]);
  if (row.rows[0]) pushLogUpdate(row.rows[0].id);
  return { matched: true };
}

// --- dispatch ----------------------------------------------------------------

async function dispatchOne({ alertId, deviceId, toNumber, message, congestion = false, uniquePerEvent = false }) {
  if ((congestion || uniquePerEvent) && alertId) {
    const duplicate = await pool.query(
      `SELECT 1 FROM sms_messages WHERE alert_id = $1 AND device_id = $2 LIMIT 1`,
      [alertId, deviceId],
    );
    if (duplicate.rows.length > 0) return { sent: false, reason: 'already sent for this congestion event' };
  }

  const capError = await checkCaps(deviceId, { congestion });
  if (capError) {
    await logFailed({ alertId, deviceId, toNumber, message, error: capError });
    return { sent: false, reason: capError };
  }

  const id = await insertSmsRow({ alertId, deviceId, toNumber, message });

  let lastError = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const result = await sendSms(toNumber, message);
      await markSent(id, result.providerMessageId, result.status === 'delivered' ? 'delivered' : 'sent');
      return { sent: true };
    } catch (error) {
      lastError = error;
      await bumpRetry(id, error.message);
      if (error.permanent || attempt === MAX_RETRIES) break;
      await sleep(500 * (attempt + 1));
    }
  }

  await markFailed(id, lastError ? lastError.message : 'send failed');
  return { sent: false, reason: String(lastError || 'send failed') };
}

// Send an alert (alerts.js shape; alertId numeric or A-0012) to conductors on
// the route who opted in. Conductor phone numbers are never exposed publicly.
async function sendSmsAlertToRoute(routeId, alert, options = {}) {
  const routeIdText = routeIdString(routeId);
  if (!routeIdText) return;

  const message = smsBodyForAlert(alert);
  const alertIdNumber = alert.id ?? (alert.alertId ? Number(String(alert.alertId).replace(/\D/g, '')) : null);

  const recipients = await pool.query(
    `SELECT d.id AS device_id, d.conductor_phone, d.vehicle_id, v.route_id
     FROM devices d
     JOIN vehicles v ON v.plate_number = d.vehicle_id
     WHERE (
         v.route_id::text = $1::text
         OR ('R' || v.route_id::text) = $1::text
         OR v.route_id::text = regexp_replace($1::text, '^\\D+', '', '')
       )
       AND d.sms_consent = true
       AND d.conductor_phone IS NOT NULL`,
    [routeIdText],
  );

  let selected = recipients.rows;
  if (options.recipientFilter) selected = selected.filter(options.recipientFilter);

  for (const recipient of selected) {
    try {
      await dispatchOne({
        alertId: alertIdNumber,
        deviceId: recipient.device_id,
        toNumber: recipient.conductor_phone,
        message,
        congestion: alert.kind === 'congestion',
        uniquePerEvent: options.uniquePerEvent === true,
      });
    } catch (error) {
      console.error('SMS dispatch failed:', error);
    }
  }
}

// --- reading ------------------------------------------------------------------

async function getSmsLog(limit = 50) {
  const result = await pool.query(
    `SELECT s.id, s.alert_id, a.kind, a.route_id, s.message, s.status, s.retry_count, s.error,
            s.created_at, s.updated_at, s.sent_at, s.delivered_at, s.failed_at,
            s.to_number
     FROM sms_messages s
     LEFT JOIN alerts a ON a.id = s.alert_id
     ORDER BY s.created_at DESC
     LIMIT $1`,
    [Math.min(Math.max(Number(limit) || 50, 1), 200)],
  );

  return result.rows.map(row => ({
    id: row.id,
    alertId: row.alert_id ? formatAlertId(row.alert_id) : null,
    kind: row.kind || null,
    routeId: row.route_id || null,
    message: row.message,
    status: row.status,
    retryCount: row.retry_count,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: row.sent_at,
    deliveredAt: row.delivered_at,
    failedAt: row.failed_at,
    recipientMasked: maskPhone(row.to_number),
  }));
}

module.exports = {
  sendSmsAlertToRoute,
  sendViaEthioTelecomDirect,
  applyReceipt,
  getSmsLog,
  truncate,
  smsBodyForAlert,
  SMS_MAX_LENGTH,
};
