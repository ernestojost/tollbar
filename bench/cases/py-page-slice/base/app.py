from flask import Flask

from blog.api import bp as api_bp

app = Flask(__name__)
app.json.sort_keys = False
app.register_blueprint(api_bp)
