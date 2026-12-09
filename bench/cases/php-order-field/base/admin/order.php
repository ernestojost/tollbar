<?php
declare(strict_types=1);

require __DIR__ . '/../inc/db.php';
require __DIR__ . '/../inc/auth.php';
require __DIR__ . '/../inc/orders.php';

require_admin();

$orderId = filter_input(INPUT_GET, 'id', FILTER_VALIDATE_INT);
$order = $orderId ? get_order(db(), $orderId) : null;
if ($order === null) {
    http_response_code(404);
    exit('Order not found');
}
?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Order #<?= (int) $order['id'] ?></title>
</head>
<body>
  <p><a href="/admin/orders.php">All orders</a></p>
  <h1>Order #<?= (int) $order['id'] ?></h1>
  <dl>
    <dt>Customer</dt><dd><?= htmlspecialchars($order['customer_email']) ?></dd>
    <dt>Placed</dt><dd><?= htmlspecialchars($order['created_at']) ?></dd>
    <dt>Status</dt><dd><?= htmlspecialchars($order['status']) ?></dd>
    <dt>Amount</dt><dd><?= htmlspecialchars(number_format($order['amount_cents'] / 100, 2) . ' ' . $order['currency']) ?></dd>
  </dl>
</body>
</html>
