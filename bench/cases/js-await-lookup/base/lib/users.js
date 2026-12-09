const fs = require('node:fs/promises');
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

async function readUsers() {
  try {
    return JSON.parse(await fs.readFile(FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeUsers(users) {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(users, null, 2));
}

function normalizeEmail(email) {
  return String(email).trim().toLowerCase();
}

/** Resolves to the user with that email, or null. */
async function findUserByEmail(email) {
  const users = await readUsers();
  return users.find((u) => u.email === normalizeEmail(email)) || null;
}

/** Adds a user. Throws EmailTaken if the email is already registered. */
async function createUser({ email, name, passwordHash }) {
  const users = await readUsers();
  const normalized = normalizeEmail(email);
  if (users.some((u) => u.email === normalized)) throw new EmailTaken();
  const user = { id: crypto.randomUUID(), email: normalized, name, passwordHash, createdAt: new Date().toISOString() };
  users.push(user);
  await writeUsers(users);
  return user;
}

/** Resolves to the user when the email and password match, otherwise null. */
async function verifyLogin(email, password) {
  const user = await findUserByEmail(email);
  if (!user) return null;
  return (await bcrypt.compare(password, user.passwordHash)) ? user : null;
}

module.exports = { findUserByEmail, createUser, verifyLogin, EmailTaken };
