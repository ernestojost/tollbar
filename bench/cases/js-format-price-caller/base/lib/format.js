/**
 * Formats an amount in cents as money, e.g. formatPrice(1250, 'EUR') -> "€12.50".
 */
function formatPrice(cents, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

module.exports = { formatPrice };
