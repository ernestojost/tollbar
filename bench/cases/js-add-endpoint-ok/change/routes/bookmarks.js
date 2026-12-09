const express = require('express');
const db = require('../db');
const { requireUser } = require('../middleware/auth');

const bookmarksRouter = express.Router();
bookmarksRouter.use(requireUser);

const MAX_URL = 2048;
const MAX_TITLE = 200;
const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 30;

/** Checks a bookmark from the request body. Returns { value } when it is fine, { error } otherwise. */
function validate(body) {
  let url;
  try {
    url = new URL(typeof body.url === 'string' ? body.url.trim() : '');
  } catch {
    return { error: 'url must be a full http or https address' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'url must be a full http or https address' };
  }
  if (url.href.length > MAX_URL) return { error: `url can have at most ${MAX_URL} characters` };

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title.length > MAX_TITLE) return { error: `title can have at most ${MAX_TITLE} characters` };

  const rawTags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(rawTags) || rawTags.length > MAX_TAGS) {
    return { error: `tags must be a list of at most ${MAX_TAGS} words` };
  }
  const tags = [];
  for (const tag of rawTags) {
    const clean = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    if (!clean || clean.length > MAX_TAG_LENGTH) {
      return { error: `each tag needs 1 to ${MAX_TAG_LENGTH} characters` };
    }
    if (!tags.includes(clean)) tags.push(clean);
  }

  return { value: { url: url.href, title: title || url.hostname, tags } };
}

bookmarksRouter.get('/', async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, url, title, tags, created_at FROM bookmarks WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
    [req.user.id],
  );
  res.json(rows);
});

bookmarksRouter.post('/', async (req, res) => {
  const { value, error } = validate(req.body ?? {});
  if (error) return res.status(400).json({ error });
  const { rows } = await db.query(
    'INSERT INTO bookmarks (user_id, url, title, tags) VALUES ($1, $2, $3, $4) RETURNING id, url, title, tags, created_at',
    [req.user.id, value.url, value.title, value.tags],
  );
  res.status(201).json(rows[0]);
});

bookmarksRouter.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Bookmark not found' });
  const { rowCount } = await db.query('DELETE FROM bookmarks WHERE id = $1 AND user_id = $2', [id, req.user.id]);
  if (!rowCount) return res.status(404).json({ error: 'Bookmark not found' });
  res.status(204).end();
});

module.exports = { bookmarksRouter };
