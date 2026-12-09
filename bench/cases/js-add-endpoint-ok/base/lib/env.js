const REQUIRED = ['DATABASE_URL', 'SESSION_SECRET'];

/** Returns the names of the required environment variables that are missing or empty. */
function validate(vars) {
  return REQUIRED.filter((name) => !vars[name] || !vars[name].trim());
}

module.exports = { validate };
