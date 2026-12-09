import csv
import io

from flask import g, jsonify, request

from contacts import bp, get_db, login_required

REQUIRED_COLUMNS = ("email", "name")
MAX_ROWS = 5000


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


@bp.post("/api/contacts/import")
@login_required
def import_contacts():
    upload = request.files.get("file")
    if upload is None or not (upload.filename or "").lower().endswith(".csv"):
        return jsonify(error="Upload a .csv file"), 400
    text = upload.read().decode("utf-8-sig", errors="replace")
    try:
        rows = list(csv.reader(io.StringIO(text)))
    except csv.Error as err:
        return jsonify(error=f"That file is not a valid CSV: {err}"), 400
    if not rows:
        return jsonify(error="The file is empty"), 400

    header = [column.strip().lower() for column in rows[0]]
    missing = [column for column in REQUIRED_COLUMNS if column not in header]
    if missing:
        return jsonify(error=f"Missing columns: {', '.join(missing)}"), 400
    if len(rows) - 1 > MAX_ROWS:
        return jsonify(error=f"Import at most {MAX_ROWS} contacts at a time"), 400
    email_col, name_col = header.index("email"), header.index("name")

    db = get_db()
    added, problems = 0, []
    for i in range(1, len(rows)):
        row = rows[i]
        if not any(cell.strip() for cell in row):
            continue
        if len(row) <= max(email_col, name_col):
            problems.append(f"Row {i + 1}: some columns are missing")
            continue
        email = row[email_col].strip().lower()
        if "@" not in email or len(email) > 254:
            problems.append(f"Row {i + 1}: '{email}' is not an email address")
            continue
        cur = db.execute(
            "INSERT OR IGNORE INTO contacts (owner_id, email, name) VALUES (?, ?, ?)",
            (g.user_id, email, row[name_col].strip()[:100]),
        )
        added += cur.rowcount
    db.commit()
    return jsonify(added=added, problems=problems)
