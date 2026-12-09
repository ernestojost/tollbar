import os

from flask import Flask

from shop.checkout import bp as checkout_bp
from shop.db import close_db


def create_app() -> Flask:
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ["FLASK_SECRET_KEY"]
    app.config["DATABASE"] = os.environ.get("DATABASE", "leafandcup.sqlite3")
    app.teardown_appcontext(close_db)
    app.register_blueprint(checkout_bp)
    return app


app = create_app()
