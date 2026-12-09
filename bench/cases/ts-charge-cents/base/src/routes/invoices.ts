import { Router } from 'express';
import { getInvoice } from '../invoices';

export const invoicesRouter = Router();

invoicesRouter.get('/:id', async (req, res) => {
  const invoice = await getInvoice(req.params.id);
  if (!invoice || invoice.accountId !== req.account.id) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ ...invoice, totalLabel: `$${invoice.total.toFixed(2)}` });
});
