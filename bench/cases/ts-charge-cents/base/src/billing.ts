const PAYMENTS_URL = process.env.PAYMENTS_URL ?? 'https://payments.internal';

export interface Charge {
  id: string;
  status: 'succeeded' | 'failed';
}

/**
 * Charges the customer's saved card.
 * amountCents is an integer number of cents: 1999 charges $19.99.
 */
export async function chargeCard(customerId: string, amountCents: number, description: string): Promise<Charge> {
  const res = await fetch(`${PAYMENTS_URL}/v1/charges`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.PAYMENTS_TOKEN}`,
    },
    body: JSON.stringify({ customer: customerId, amount: amountCents, currency: 'usd', description }),
  });
  if (!res.ok) throw new Error(`Payments API answered ${res.status}`);
  return (await res.json()) as Charge;
}
