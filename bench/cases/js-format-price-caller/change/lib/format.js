const config = require('../config');

/**
 * Formats an amount in cents as money in the shop's locale,
 * e.g. formatPrice('EUR', 1250) -> "12,50 €" with the de-DE locale.
 */
function formatPrice(currency, cents, locale = config.locale) {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(cents / 100);
}

module.exports = { formatPrice };
