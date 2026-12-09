import { Router } from 'express';
import { chargeCard } from '../billing';
import { getInvoice, markPaid } from '../invoices';

export const invoicesRouter = Router();

invoicesRouter.get('/:id', async (req, res) => {
  const invoice = await getInvoice(req.params.id);
  if (!invoice || invoice.accountId !== req.account.id) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ ...invoice, totalLabel: `$${invoice.total.toFixed(2)}` });
});

invoicesRouter.post('/:id/pay', async (req, res) => {
  const invoice = await getInvoice(req.params.id);
  if (!invoice || invoice.accountId !== req.account.id) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  if (invoice.status !== 'open') {
    res.status(409).json({ error: `This invoice is ${invoice.status}` });
    return;
  }
  const charge = await chargeCard(req.account.customerId, invoice.total, `Invoice ${invoice.number}`);
  if (charge.status !== 'succeeded') {
    res.status(402).json({ error: 'The card was declined' });
    return;
  }
  await markPaid(invoice.id, charge.id);
  res.json({ ok: true, chargeId: charge.id });
});
