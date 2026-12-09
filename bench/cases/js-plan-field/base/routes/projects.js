const express = require('express');
const db = require('../db');

const projectsRouter = express.Router();

projectsRouter.get('/', async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, name, created_at FROM projects WHERE account_id = $1 AND archived_at IS NULL ORDER BY name',
    [req.account.id],
  );
  res.json(rows);
});

projectsRouter.post('/', async (req, res) => {
  const { name: rawName } = req.body ?? {};
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Project names need 1 to 80 characters' });

  const { rows } = await db.query(
    'INSERT INTO projects (account_id, name, created_by) VALUES ($1, $2, $3) RETURNING id, name, created_at',
    [req.account.id, name, req.user.id],
  );
  res.status(201).json(rows[0]);
});

projectsRouter.post('/:id/archive', async (req, res) => {
  const { rowCount } = await db.query(
    'UPDATE projects SET archived_at = now() WHERE id = $1 AND account_id = $2 AND archived_at IS NULL',
    [req.params.id, req.account.id],
  );
  if (!rowCount) return res.status(404).json({ error: 'Project not found' });
  res.status(204).end();
});

module.exports = { projectsRouter };
