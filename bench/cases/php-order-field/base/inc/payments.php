<?php
declare(strict_types=1);

define('PAYMENTS_API', getenv('PAYMENTS_API') ?: 'https://payments.internal/v1');

/**
 * Refunds $amountCents of a captured payment through the payment provider.
 * Returns the provider's refund id; throws RuntimeException when the provider refuses it.
 */
function refund_payment(string $paymentId, int $amountCents): string
{
    $ch = curl_init(PAYMENTS_API . '/payments/' . rawurlencode($paymentId) . '/refunds');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('PAYMENTS_TOKEN'), 'Content-Type: application/json'],
        CURLOPT_POSTFIELDS => json_encode(['amount' => $amountCents]),
        CURLOPT_TIMEOUT => 15,
    ]);
    $body = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    $data = is_string($body) ? json_decode($body, true) : null;
    if ($status !== 200 || !isset($data['id'])) {
        throw new RuntimeException($data['message'] ?? 'Refund failed');
    }
    return $data['id'];
}
