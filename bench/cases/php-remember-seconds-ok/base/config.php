<?php
declare(strict_types=1);

define('RATES_URL', getenv('RATES_URL') ?: 'https://rates.example.com/latest?base=USD');
define('CACHE_DIR', __DIR__ . '/storage/cache');
define('CURRENCIES', ['USD', 'EUR', 'GBP', 'BRL', 'ARS', 'UYU', 'MXN']);
