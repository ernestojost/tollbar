/** Lets the request through only for signed-in staff with the admin role. */
function requireAdmin(req, res, next) {
  if (!req.session.staffId) return res.status(401).json({ error: 'Please sign in' });
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  next();
}

module.exports = { requireAdmin };
