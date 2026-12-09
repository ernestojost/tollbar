<?php
declare(strict_types=1);

/**
 * One order as an array with the keys id, customer_email, status, amount_cents, currency,
 * payment_id and created_at; null if there is no such order.
 */
function get_order(PDO $db, int $id): ?array
{
    $stmt = $db->prepare(
        'SELECT id, customer_email, status, amount_cents, currency, payment_id, created_at FROM orders WHERE id = ?'
    );
    $stmt->execute([$id]);
    $order = $stmt->fetch();
    return $order === false ? null : $order;
}

function mark_refunded(PDO $db, int $id, int $amountCents, string $refundId): void
{
    $stmt = $db->prepare(
        "UPDATE orders SET status = 'refunded', refunded_cents = ?, refund_id = ?, refunded_at = NOW() WHERE id = ?"
    );
    $stmt->execute([$amountCents, $refundId, $id]);
}
