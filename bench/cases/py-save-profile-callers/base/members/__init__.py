from functools import wraps

from flask import Blueprint, g, jsonify, redirect, request, session

bp = Blueprint("members", __name__)


@bp.before_app_request
def load_member():
    g.user = None
    member_id = session.get("member_id")
    if member_id is not None:
        g.user = g.db.execute(
            "SELECT id, display_name, handle, bio FROM members WHERE id = ?", (member_id,)
        ).fetchone()


def login_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        if g.user is None:
            if request.path.startswith("/api/"):
                return jsonify(error="Please sign in"), 401
            return redirect("/login")
        return view(*args, **kwargs)

    return wrapped


from members import api, views  # noqa: E402,F401  (registers the routes)
