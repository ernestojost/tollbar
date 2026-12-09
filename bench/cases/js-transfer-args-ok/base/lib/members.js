const db = require('../db');

async function findMemberById(id) {
  const { rows } = await db.query('SELECT id, handle, wallet_id FROM members WHERE id = $1', [id]);
  return rows[0] || null;
}

/** Handles are unique and compared without case. */
async function findMemberByHandle(handle) {
  const { rows } = await db.query('SELECT id, handle, wallet_id FROM members WHERE lower(handle) = lower($1)', [handle]);
  return rows[0] || null;
}

async function requireMember(req, res, next) {
  const member = req.session.memberId ? await findMemberById(req.session.memberId) : null;
  if (!member) return res.status(401).json({ error: 'Please sign in' });
  req.member = member;
  next();
}

module.exports = { findMemberById, findMemberByHandle, requireMember };
