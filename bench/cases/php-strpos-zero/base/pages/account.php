<?php
require_login();
$user = current_user();
$stmt = db()->prepare('SELECT id, created_at, total_cents, status FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20');
$stmt->execute([$user['id']]);
$orders = $stmt->fetchAll();
?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Your account</title>
</head>
<body>
  <h1>Hello, <?= htmlspecialchars($user['name']) ?></h1>
  <h2>Your orders</h2>
  <?php if (!$orders): ?>
    <p>No orders yet.</p>
  <?php else: ?>
    <table>
      <tr><th>Order</th><th>Date</th><th>Total</th><th>Status</th></tr>
      <?php foreach ($orders as $order): ?>
        <tr>
          <td>#<?= (int) $order['id'] ?></td>
          <td><?= htmlspecialchars(date('M j, Y', strtotime($order['created_at']))) ?></td>
          <td>$<?= number_format($order['total_cents'] / 100, 2) ?></td>
          <td><?= htmlspecialchars($order['status']) ?></td>
        </tr>
      <?php endforeach; ?>
    </table>
  <?php endif; ?>
</body>
</html>
