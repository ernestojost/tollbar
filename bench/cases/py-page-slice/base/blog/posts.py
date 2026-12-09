import json
from functools import lru_cache
from pathlib import Path

CONTENT = Path(__file__).resolve().parent.parent / "content" / "posts.json"


@lru_cache(maxsize=1)
def load_posts() -> list[dict]:
    """Every post, newest first. The editor exports posts.json and each deploy restarts the app."""
    posts = json.loads(CONTENT.read_text(encoding="utf-8"))
    return sorted(posts, key=lambda p: p["date"], reverse=True)


def find_post(slug: str) -> dict | None:
    return next((p for p in load_posts() if p["slug"] == slug), None)


def summary(post: dict) -> dict:
    return {"slug": post["slug"], "title": post["title"], "date": post["date"], "excerpt": post["excerpt"]}
