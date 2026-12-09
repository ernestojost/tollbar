from datetime import datetime, timezone

from app.db import connect


def schedule_reminder(user_id: int, when: datetime, text: str) -> int:
    """Queue a reminder for user_id at `when` (a timezone-aware datetime). Returns its id.

    The mail worker sends every reminder whose send_at has passed.
    """
    send_at = when.astimezone(timezone.utc).isoformat()
    conn = connect()
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO reminders (user_id, send_at, text) VALUES (?, ?, ?)",
                (user_id, send_at, text[:200]),
            )
        return cur.lastrowid
    finally:
        conn.close()


def cancel_reminders(user_id: int) -> None:
    """Drops every pending reminder of the user (used when they turn reminders off)."""
    conn = connect()
    try:
        with conn:
            conn.execute("DELETE FROM reminders WHERE user_id = ? AND sent_at IS NULL", (user_id,))
    finally:
        conn.close()
