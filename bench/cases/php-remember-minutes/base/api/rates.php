<?php
declare(strict_types=1);

require __DIR__ . '/../config.php';
require __DIR__ . '/../inc/rates.php';

header('Content-Type: application/json');

try {
    $rates = fetch_rates();
} catch (RuntimeException $e) {
    error_log('rates: ' . $e->getMessage());
    http_response_code(503);
    echo json_encode(['error' => 'Rates are not available right now']);
    exit;
}

echo json_encode(['base' => 'USD', 'rates' => $rates]);
