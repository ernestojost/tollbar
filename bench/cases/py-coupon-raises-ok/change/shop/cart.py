from decimal import Decimal

from flask import Blueprint, abort, jsonify, request, session

from shop.coupons import find_coupon
from shop.db import get_db

bp = Blueprint("cart", __name__)

MAX_QUANTITY = 20


def load_cart() -> dict:
    return session.get("cart") or {"items": {}, "coupon": None, "discount": "0"}


def save_cart(cart: dict) -> None:
    session["cart"] = cart


def cart_subtotal(cart: dict) -> Decimal:
    if not cart["items"]:
        return Decimal("0")
    rows = get_db().execute("SELECT id, price_cents FROM books WHERE in_stock = 1").fetchall()
    prices = {str(row["id"]): row["price_cents"] for row in rows}
    cents = sum(prices[book_id] * qty for book_id, qty in cart["items"].items() if book_id in prices)
    return Decimal(cents) / 100


def cart_summary(cart: dict) -> dict:
    subtotal = cart_subtotal(cart)
    discount = min(Decimal(cart["discount"]), subtotal)
    return {
        "items": cart["items"],
        "coupon": cart["coupon"],
        "subtotal": str(subtotal),
        "discount": str(discount),
        "total": str(subtotal - discount),
    }


@bp.get("/api/cart")
def show_cart():
    return jsonify(cart_summary(load_cart()))


@bp.post("/api/cart/items")
def add_item():
    data = request.get_json(silent=True) or {}
    book_id = str(data.get("book_id", ""))
    qty = data.get("quantity", 1)
    if type(qty) is not int or not 1 <= qty <= MAX_QUANTITY:
        abort(400, f"quantity must be between 1 and {MAX_QUANTITY}")
    if get_db().execute("SELECT 1 FROM books WHERE id = ? AND in_stock = 1", (book_id,)).fetchone() is None:
        abort(404, "That book is not available")
    cart = load_cart()
    cart["items"][book_id] = min(cart["items"].get(book_id, 0) + qty, MAX_QUANTITY)
    save_cart(cart)
    return jsonify(cart_summary(cart))


@bp.post("/api/cart/coupon")
def apply_coupon():
    data = request.get_json(silent=True) or {}
    code = str(data.get("code", "")).strip()
    if not code:
        abort(400, "Enter a coupon code")
    amount = find_coupon(code).amount
    cart = load_cart()
    cart["coupon"] = code.upper()
    cart["discount"] = str(amount)
    save_cart(cart)
    return jsonify(cart_summary(cart))
