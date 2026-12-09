import sqlite3
from functools import wraps

from flask import Blueprint, current_app, g, jsonify, session

bp = Blueprint("contacts", __name__)


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        g.db = sqlite3.connect(current_app.config["DATABASE"])
        g.db.row_factory = sqlite3.Row
    return g.db


def close_db(exc=None) -> None:
    db = g.pop("db", None)
    if db is not None:
        db.close()


def login_required(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        user_id = session.get("user_id")
        if user_id is None:
            return jsonify(error="Please sign in"), 401
        g.user_id = user_id
        return view(*args, **kwargs)

    return wrapped


from contacts import views  # noqa: E402,F401  (registers the routes)
