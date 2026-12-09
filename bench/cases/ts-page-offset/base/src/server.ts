import express, { type NextFunction, type Request, type Response } from 'express';
import { query } from './db';
import { ordersRouter } from './routes/orders';

declare global {
  namespace Express {
    interface Request {
      shopId: number;
    }
  }
}

/** The dashboard sends the shop's API key; every route below works on that shop only. */
async function loadShop(req: Request, res: Response, next: NextFunction) {
  const key = req.get('x-api-key') ?? '';
  const [shop] = await query<{ id: number }>('SELECT id FROM shops WHERE api_key = $1 AND active', [key]);
  if (!shop) {
    res.status(401).json({ error: 'Unknown API key' });
    return;
  }
  req.shopId = shop.id;
  next();
}

const app = express();
app.use(express.json());
app.use('/api', loadShop);
app.use('/api/orders', ordersRouter);

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);
