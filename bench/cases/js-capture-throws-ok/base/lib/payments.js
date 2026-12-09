const API = process.env.PAYMENTS_API_URL || 'https://payments.internal/api';

class PaymentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PaymentError';
    this.status = 402;
    this.expose = true;
  }
}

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
 * Captures a payment that was authorized at checkout. Resolves to the capture id.
 * Throws PaymentError when the authorization is declined or has expired.
 */
async function capture(paymentId) {
  const { res, body } = await post(`/payments/${encodeURIComponent(paymentId)}/capture`);
  if (!res.ok) throw new PaymentError(body.message || `Capture failed (HTTP ${res.status})`);
  return body.id;
}

/** Releases an authorization without charging it. Throws PaymentError like capture(). */
async function voidAuthorization(paymentId) {
  const { res, body } = await post(`/payments/${encodeURIComponent(paymentId)}/void`);
  if (!res.ok) throw new PaymentError(body.message || `Void failed (HTTP ${res.status})`);
}

module.exports = { capture, voidAuthorization, PaymentError };
