import express, { type NextFunction, type Request, type Response } from 'express';
import { pool } from './invoices';
import { invoicesRouter } from './routes/invoices';

export interface Account {
  id: string;
  name: string;
  customerId: string;
}

declare global {
  namespace Express {
    interface Request {
      account: Account;
    }
  }
}

/** Every API call carries the account's API token; the dashboard proxies it for signed-in users. */
async function loadAccount(req: Request, res: Response, next: NextFunction) {
  const token = req.get('authorization')?.replace(/^Bearer /, '') ?? '';
  const { rows } = await pool.query<Account>(
    'SELECT id, name, customer_id AS "customerId" FROM accounts WHERE api_token = $1',
    [token],
  );
  if (!rows[0]) {
    res.status(401).json({ error: 'Unknown API token' });
    return;
  }
  req.account = rows[0];
  next();
}

const app = express();
app.use(express.json());
app.use('/api', loadAccount);
app.use('/api/invoices', invoicesRouter);

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);
