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

/** Recomputes the product's average rating (one decimal) and review count. */
async function refreshRating(productId: number): Promise<void> {
  const reviews = await query<{ stars: number }>('SELECT stars FROM reviews WHERE product_id = $1', [productId]);
  const sum = reviews.reduce((total, r) => total + r.stars, 0);
  const average = Math.round((sum / reviews.length) * 10) / 10;
  await query('UPDATE products SET rating = $1, review_count = $2 WHERE id = $3', [average, reviews.length, productId]);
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
  const productId = Number(req.params.productId);
  const [review] = await query<{ id: number }>(
    'INSERT INTO reviews (product_id, author_id, stars, body) VALUES ($1, $2, $3, $4) RETURNING id',
    [productId, req.user.id, stars, body.trim()],
  );
  await refreshRating(productId);
  res.status(201).json(review);
});

reviewsRouter.delete('/:productId/reviews/:reviewId', async (req, res) => {
  if (!req.user) {
    res.status(401).json({ error: 'Please sign in' });
    return;
  }
  const productId = Number(req.params.productId);
  const deleted = await query<{ id: number }>(
    'DELETE FROM reviews WHERE id = $1 AND product_id = $2 AND author_id = $3 RETURNING id',
    [Number(req.params.reviewId), productId, req.user.id],
  );
  if (!deleted.length) {
    res.status(404).json({ error: 'Review not found' });
    return;
  }
  await refreshRating(productId);
  res.status(204).end();
});
