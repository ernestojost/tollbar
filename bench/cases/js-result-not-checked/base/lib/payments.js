const API = process.env.PAYMENTS_API_URL || 'https://payments.internal/api';

function headers() {
  return {
    authorization: `Bearer ${process.env.PAYMENTS_TOKEN}`,
    'content-type': 'application/json',
  };
}

async function post(path) {
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: headers() });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

/**
 * Captures a payment that was authorized at checkout.
 * Resolves to { ok: true, captureId } or { ok: false, reason }: a declined or expired
 * authorization does not throw.
 */
async function capture(paymentId) {
  const { res, body } = await post(`/payments/${encodeURIComponent(paymentId)}/capture`);
  if (!res.ok) return { ok: false, reason: body.message || `HTTP ${res.status}` };
  return { ok: true, captureId: body.id };
}

/** Releases an authorization without charging it. Same result shape as capture(). */
async function voidAuthorization(paymentId) {
  const { res, body } = await post(`/payments/${encodeURIComponent(paymentId)}/void`);
  if (!res.ok) return { ok: false, reason: body.message || `HTTP ${res.status}` };
  return { ok: true };
}

module.exports = { capture, voidAuthorization };
