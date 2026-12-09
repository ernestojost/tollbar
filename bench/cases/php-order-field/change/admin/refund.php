<?php
declare(strict_types=1);

require __DIR__ . '/../inc/db.php';
require __DIR__ . '/../inc/auth.php';
require __DIR__ . '/../inc/orders.php';
require __DIR__ . '/../inc/payments.php';

require_admin();

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    exit('Method not allowed');
}
verify_csrf();

$orderId = filter_input(INPUT_POST, 'order_id', FILTER_VALIDATE_INT);
$db = db();
$order = $orderId ? get_order($db, $orderId) : null;
if ($order === null) {
    http_response_code(404);
    exit('Order not found');
}
if ($order['status'] !== 'paid') {
    http_response_code(409);
    exit('Only paid orders can be refunded');
}

$amountCents = (int) round($order['total'] * 100);
try {
    $refundId = refund_payment($order['payment_id'], $amountCents);
} catch (RuntimeException $e) {
    http_response_code(502);
    exit('The payment provider refused the refund: ' . htmlspecialchars($e->getMessage()));
}
mark_refunded($db, $orderId, $amountCents, $refundId);

header('Location: /admin/order.php?id=' . $orderId . '&refunded=1');
exit;
