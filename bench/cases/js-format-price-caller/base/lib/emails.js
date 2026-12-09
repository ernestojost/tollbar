const nodemailer = require('nodemailer');
const config = require('../config');
const { formatPrice } = require('./format');

const transport = nodemailer.createTransport(process.env.SMTP_URL);

function orderConfirmationText(order) {
  const lines = order.items.map(
    (item) => `${item.quantity} x ${item.name}  ${formatPrice(item.price_cents * item.quantity, order.currency)}`,
  );
  return [
    `Hi ${order.customer_name},`,
    '',
    `Thanks for your order #${order.id}. This is what we'll send you:`,
    '',
    ...lines,
    '',
    `Shipping: ${formatPrice(order.shipping_cents, order.currency)}`,
    `Total: ${formatPrice(order.total_cents, order.currency)}`,
    '',
    `${config.shopName}`,
  ].join('\n');
}

/** Called by the payment webhook once an order is paid. */
async function sendOrderConfirmation(order) {
  await transport.sendMail({
    from: `${config.shopName} <orders@fernandpot.shop>`,
    to: order.customer_email,
    subject: `Order #${order.id} confirmed`,
    text: orderConfirmationText(order),
  });
}

module.exports = { sendOrderConfirmation, orderConfirmationText };
