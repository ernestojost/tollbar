from decimal import ROUND_HALF_UP, Decimal

CENT = Decimal("0.01")
FREE_SHIPPING_FROM = Decimal("40.00")
FLAT_SHIPPING = Decimal("4.90")


def money(value) -> Decimal:
    """Round to cents, halves up, the way the receipts show it."""
    return Decimal(str(value)).quantize(CENT, rounding=ROUND_HALF_UP)


def apply_discount(amount: Decimal, percent) -> Decimal:
    """Return amount with a percentage taken off. percent goes from 0 to 100: 15 means 15% off."""
    if not 0 <= percent <= 100:
        raise ValueError(f"discount out of range: {percent}")
    return money(amount - amount * Decimal(str(percent)) / 100)


def shipping_for(amount: Decimal) -> Decimal:
    """Flat shipping, free from FREE_SHIPPING_FROM."""
    return Decimal("0.00") if amount >= FREE_SHIPPING_FROM else FLAT_SHIPPING
