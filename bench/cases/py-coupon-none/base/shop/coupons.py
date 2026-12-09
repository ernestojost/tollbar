from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from shop.db import get_db


@dataclass(frozen=True)
class Coupon:
    code: str
    amount: Decimal
    expires_on: date


def find_coupon(code: str) -> Coupon | None:
    """Return the coupon for `code` (case-insensitive), or None if there is no such coupon or it has expired."""
    row = get_db().execute(
        "SELECT code, amount_cents, expires_on FROM coupons WHERE code = ?", (code.upper(),)
    ).fetchone()
    if row is None or row["expires_on"] < date.today():
        return None
    return Coupon(row["code"], Decimal(row["amount_cents"]) / 100, row["expires_on"])
