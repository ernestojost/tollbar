import hashlib
import os
import sqlite3

from fastapi import Depends, Header, HTTPException

DB_PATH = os.environ.get("TASKBOX_DB", "taskbox.sqlite3")


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def get_db():
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


def current_user(authorization: str = Header(default=""), db: sqlite3.Connection = Depends(get_db)):
    """The user that owns the bearer token (tokens are stored hashed)."""
    token = authorization.removeprefix("Bearer ").strip()
    digest = hashlib.sha256(token.encode()).hexdigest()
    row = db.execute(
        "SELECT u.id, u.email FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_sha256 = ?",
        (digest,),
    ).fetchone()
    if row is None:
        raise HTTPException(status_code=401, detail="Invalid token")
    return row
