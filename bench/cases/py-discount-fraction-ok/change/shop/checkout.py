from decimal import Decimal

from flask import Blueprint, abort, jsonify, session

from shop.db import get_db
from shop.pricing import apply_discount, money, shipping_for

bp = Blueprint("checkout", __name__)


def cart_lines():
    """The session cart with current prices: a list of (product row, quantity)."""
    cart = session.get("cart", {})
    rows = get_db().execute("SELECT id, name, price_cents FROM products WHERE active = 1").fetchall()
    by_id = {str(row["id"]): row for row in rows}
    return [(by_id[pid], qty) for pid, qty in cart.items() if pid in by_id and isinstance(qty, int) and qty > 0]


def current_customer():
    """The signed-in customer with their number of paid orders, or None for guests."""
    customer_id = session.get("customer_id")
    if customer_id is None:
        return None
    return get_db().execute(
        "SELECT c.id, c.email, COUNT(o.id) AS paid_orders"
        " FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.status = 'paid'"
        " WHERE c.id = ? GROUP BY c.id",
        (customer_id,),
    ).fetchone()


def compute_totals(lines, customer=None):
    items = money(sum((Decimal(row["price_cents"]) / 100 * qty for row, qty in lines), Decimal("0")))
    discount = Decimal("0.00")
    if customer is not None and customer["paid_orders"] > 0:
        discount = items - apply_discount(items, 0.15)
    shipping = shipping_for(items - discount)
    return {"items": items, "discount": discount, "shipping": shipping, "total": items - discount + shipping}


@bp.get("/api/checkout/summary")
def summary():
    lines = cart_lines()
    if not lines:
        abort(400, "Your cart is empty")
    totals = compute_totals(lines, current_customer())
    return jsonify({name: str(value) for name, value in totals.items()})
