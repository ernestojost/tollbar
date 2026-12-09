from flask import g, jsonify, request

from members import bp, login_required
from members.profile import save_profile


@bp.get("/api/me")
@login_required
def me():
    return jsonify(id=g.user["id"], display_name=g.user["display_name"], handle=g.user["handle"], bio=g.user["bio"])


@bp.put("/api/me")
@login_required
def update_me():
    data = request.get_json(silent=True) or {}
    if not save_profile(g.user["id"], data):
        return jsonify(error="Invalid profile"), 400
    return jsonify(ok=True)
