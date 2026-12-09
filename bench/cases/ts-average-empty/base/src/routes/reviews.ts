import { Router } from 'express';
import { query } from '../db';

export const reviewsRouter = Router();

interface ReviewRow {
  id: number;
  author: string;
  stars: number;
  body: string;
  created_at: string;
}

reviewsRouter.get('/:productId/reviews', async (req, res) => {
  const reviews = await query<ReviewRow>(
    `SELECT r.id, u.name AS author, r.stars, r.body, r.created_at
       FROM reviews r JOIN users u ON u.id = r.author_id
      WHERE r.product_id = $1
      ORDER BY r.created_at DESC`,
    [Number(req.params.productId)],
  );
  res.json(reviews);
});

reviewsRouter.post('/:productId/reviews', async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'Sign in to write a review' });
    return;
  }
  const { stars, body } = req.body ?? {};
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    res.status(400).json({ error: 'stars must be a whole number from 1 to 5' });
    return;
  }
  if (typeof body !== 'string' || body.trim().length < 10) {
    res.status(400).json({ error: 'Write at least 10 characters' });
    return;
  }
  const [review] = await query<{ id: number }>(
    'INSERT INTO reviews (product_id, author_id, stars, body) VALUES ($1, $2, $3, $4) RETURNING id',
    [Number(req.params.productId), req.user.id, stars, body.trim()],
  );
  res.status(201).json(review);
});
