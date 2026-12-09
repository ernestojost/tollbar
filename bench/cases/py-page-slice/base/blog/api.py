from flask import Blueprint, abort, jsonify

from blog.posts import find_post, load_posts, summary

bp = Blueprint("api", __name__)


@bp.get("/api/posts")
def list_posts():
    posts = [p for p in load_posts() if p["published"]]
    return jsonify(posts=[summary(p) for p in posts])


@bp.get("/api/posts/<slug>")
def show_post(slug):
    post = find_post(slug)
    if post is None or not post["published"]:
        abort(404)
    return jsonify(post)
