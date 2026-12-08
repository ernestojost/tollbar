// Sends email through the shop's mail provider.
async function sendResetEmail(email, token) {
  const link = `https://shop.example.com/reset?token=${encodeURIComponent(token)}`;
  await fetch(process.env.MAIL_API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.MAIL_API_KEY}` },
    body: JSON.stringify({ to: email, subject: 'Reset your password', text: `Reset it here: ${link}` }),
  });
}

module.exports = { sendResetEmail };
