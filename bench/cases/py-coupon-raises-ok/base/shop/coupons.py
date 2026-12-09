from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from werkzeug.exceptions import NotFound

from shop.db import get_db


class CouponNotFound(NotFound):
    description = "That coupon doesn't exist or has expired."


@dataclass(frozen=True)
class Coupon:
    code: str
    amount: Decimal
    expires_on: date


def find_coupon(code: str) -> Coupon:
    """Return the coupon for `code` (case-insensitive).

    Raises CouponNotFound (a 404) if there is no such coupon or it has expired.
    """
    row = get_db().execute(
        "SELECT code, amount_cents, expires_on FROM coupons WHERE code = ?", (code.upper(),)
    ).fetchone()
    if row is None or row["expires_on"] < date.today():
        raise CouponNotFound()
    return Coupon(row["code"], Decimal(row["amount_cents"]) / 100, row["expires_on"])
