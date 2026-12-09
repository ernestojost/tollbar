from decimal import Decimal

from flask import Blueprint, abort, jsonify, session

from shop.db import get_db
from shop.pricing import money, shipping_for

bp = Blueprint("checkout", __name__)


def cart_lines():
    """The session cart with current prices: a list of (product row, quantity)."""
    cart = session.get("cart", {})
    rows = get_db().execute("SELECT id, name, price_cents FROM products WHERE active = 1").fetchall()
    by_id = {str(row["id"]): row for row in rows}
    return [(by_id[pid], qty) for pid, qty in cart.items() if pid in by_id and isinstance(qty, int) and qty > 0]


def compute_totals(lines):
    items = money(sum((Decimal(row["price_cents"]) / 100 * qty for row, qty in lines), Decimal("0")))
    shipping = shipping_for(items)
    return {"items": items, "shipping": shipping, "total": items + shipping}


@bp.get("/api/checkout/summary")
def summary():
    lines = cart_lines()
    if not lines:
        abort(400, "Your cart is empty")
    totals = compute_totals(lines)
    return jsonify({name: str(value) for name, value in totals.items()})
