import os

from flask import Flask, jsonify
from werkzeug.exceptions import HTTPException

from shop.cart import bp as cart_bp
from shop.db import close_db


def create_app() -> Flask:
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ["FLASK_SECRET_KEY"]
    app.config["DATABASE"] = os.environ.get("DATABASE", "pagesandco.sqlite3")
    app.teardown_appcontext(close_db)
    app.register_blueprint(cart_bp)

    @app.errorhandler(HTTPException)
    def http_error(err):
        return jsonify(error=err.description), err.code

    return app


app = create_app()
