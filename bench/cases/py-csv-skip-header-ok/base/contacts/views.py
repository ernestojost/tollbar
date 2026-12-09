from flask import g, jsonify, request

from contacts import bp, get_db, login_required


@bp.get("/api/contacts")
@login_required
def list_contacts():
    rows = get_db().execute(
        "SELECT id, email, name, created_at FROM contacts WHERE owner_id = ? ORDER BY name COLLATE NOCASE",
        (g.user_id,),
    ).fetchall()
    return jsonify([dict(row) for row in rows])


@bp.post("/api/contacts")
@login_required
def add_contact():
    data = request.get_json(silent=True) or {}
    email = str(data.get("email", "")).strip().lower()
    name = str(data.get("name", "")).strip()[:100]
    if "@" not in email or len(email) > 254:
        return jsonify(error="Enter a valid email address"), 400
    db = get_db()
    cur = db.execute(
        "INSERT OR IGNORE INTO contacts (owner_id, email, name) VALUES (?, ?, ?)",
        (g.user_id, email, name),
    )
    db.commit()
    if cur.rowcount == 0:
        return jsonify(error="That contact is already in your list"), 409
    return jsonify(id=cur.lastrowid, email=email, name=name), 201
