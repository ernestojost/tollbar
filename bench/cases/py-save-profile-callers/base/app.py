import os
import sqlite3

from flask import Flask, g
from flask_wtf.csrf import CSRFProtect

from members import bp as members_bp

csrf = CSRFProtect()


def create_app() -> Flask:
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ["FLASK_SECRET_KEY"]
    app.config["DATABASE"] = os.environ.get("DATABASE", "community.sqlite3")
    csrf.init_app(app)

    @app.before_request
    def open_db():
        g.db = sqlite3.connect(app.config["DATABASE"])
        g.db.row_factory = sqlite3.Row

    @app.teardown_request
    def close_db(exc=None):
        db = g.pop("db", None)
        if db is not None:
            db.close()

    app.register_blueprint(members_bp)
    return app


app = create_app()
