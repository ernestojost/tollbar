import re

from flask import g

HANDLE_RE = re.compile(r"[a-z0-9_]{3,20}")


def handle_taken(handle: str, member_id: int) -> bool:
    row = g.db.execute("SELECT 1 FROM members WHERE handle = ? AND id != ?", (handle, member_id)).fetchone()
    return row is not None


def save_profile(member_id: int, data) -> tuple[bool, str]:
    """Validate the editable profile fields and store them. Returns (saved, message to show the member)."""
    name = str(data.get("display_name", "")).strip()
    handle = str(data.get("handle", "")).strip().lower()
    bio = str(data.get("bio", "")).strip()
    if not 1 <= len(name) <= 50:
        return False, "Your display name needs 1 to 50 characters."
    if not HANDLE_RE.fullmatch(handle):
        return False, "Handles are 3 to 20 lowercase letters, numbers or underscores."
    if len(bio) > 500:
        return False, "Keep your bio under 500 characters."
    if handle_taken(handle, member_id):
        return False, f"@{handle} is already taken."
    g.db.execute(
        "UPDATE members SET display_name = ?, handle = ?, bio = ? WHERE id = ?",
        (name, handle, bio, member_id),
    )
    g.db.commit()
    return True, "Profile saved."
