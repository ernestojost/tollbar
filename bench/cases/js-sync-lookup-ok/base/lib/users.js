const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');

const FILE = path.join(__dirname, '..', 'data', 'users.json');

class EmailTaken extends Error {
  constructor() {
    super('There is already an account with that email');
    this.status = 409;
    this.expose = true;
  }
}

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Loaded once at startup. Lookups read memory; every change is written back to the file.
const users = loadUsers();

async function saveUsers() {
  await fs.promises.mkdir(path.dirname(FILE), { recursive: true });
  await fs.promises.writeFile(FILE, JSON.stringify(users, null, 2));
}

function normalizeEmail(email) {
  return String(email).trim().toLowerCase();
}

/** Returns the user with that email, or null. */
function findUserByEmail(email) {
  return users.find((u) => u.email === normalizeEmail(email)) || null;
}

/** Adds a user. Throws EmailTaken if the email is already registered. */
async function createUser({ email, name, passwordHash }) {
  const normalized = normalizeEmail(email);
  if (users.some((u) => u.email === normalized)) throw new EmailTaken();
  const user = { id: crypto.randomUUID(), email: normalized, name, passwordHash, createdAt: new Date().toISOString() };
  users.push(user);
  await saveUsers();
  return user;
}

/** Resolves to the user when the email and password match, otherwise null. */
async function verifyLogin(email, password) {
  const user = findUserByEmail(email);
  if (!user) return null;
  return (await bcrypt.compare(password, user.passwordHash)) ? user : null;
}

module.exports = { findUserByEmail, createUser, verifyLogin, EmailTaken };
