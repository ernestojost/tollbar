from flask import Blueprint, abort, jsonify, request

from blog.posts import find_post, load_posts, summary

bp = Blueprint("api", __name__)

PAGE_SIZE = 10


def paginate(items: list, page: int, size: int) -> tuple[list, bool]:
    """The items on page `page` (counting from 1), and whether there is a page after it."""
    start = (page - 1) * size
    return items[start:start + size - 1], len(items) > start + size


@bp.get("/api/posts")
def list_posts():
    page = request.args.get("page", default=1, type=int)
    if page < 1:
        abort(400, "page starts at 1")
    posts = [p for p in load_posts() if p["published"]]
    page_posts, has_next = paginate(posts, page, PAGE_SIZE)
    return jsonify(posts=[summary(p) for p in page_posts], page=page, has_next=has_next)


@bp.get("/api/posts/<slug>")
def show_post(slug):
    post = find_post(slug)
    if post is None or not post["published"]:
        abort(404)
    return jsonify(post)
