import express, { type NextFunction, type Request, type Response } from 'express';
import { query } from './db';
import { reviewsRouter } from './routes/reviews';

declare global {
  namespace Express {
    interface Request {
      user?: { id: number; name: string };
    }
  }
}

/** The storefront forwards the shopper's session id; reading reviews works without one. */
async function loadUser(req: Request, res: Response, next: NextFunction) {
  const sessionId = req.get('x-session-id');
  if (sessionId) {
    const [user] = await query<{ id: number; name: string }>(
      'SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.expires_at > now()',
      [sessionId],
    );
    req.user = user;
  }
  next();
}

const app = express();
app.use(express.json());
app.use(loadUser);
app.use('/api/products', reviewsRouter);

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);
