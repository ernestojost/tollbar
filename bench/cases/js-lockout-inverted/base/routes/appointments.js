const express = require('express');
const db = require('../db');

const appointmentsRouter = express.Router();

appointmentsRouter.use((req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Please sign in' });
  next();
});

appointmentsRouter.get('/', async (req, res) => {
  const { rows } = await db.query(
    `SELECT a.id, a.starts_at, a.status, d.name AS doctor
       FROM appointments a JOIN doctors d ON d.id = a.doctor_id
      WHERE a.patient_id = $1 AND a.starts_at >= now()
      ORDER BY a.starts_at`,
    [req.session.userId],
  );
  res.json(rows);
});

module.exports = { appointmentsRouter };
