import os

from flask import Flask
from flask_wtf.csrf import CSRFProtect

from contacts import bp as contacts_bp
from contacts import close_db

csrf = CSRFProtect()


def create_app() -> Flask:
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ["FLASK_SECRET_KEY"]
    app.config["DATABASE"] = os.environ.get("DATABASE", "outreach.sqlite3")
    app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024
    csrf.init_app(app)
    app.teardown_appcontext(close_db)
    app.register_blueprint(contacts_bp)
    return app


app = create_app()
