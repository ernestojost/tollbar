<?php
declare(strict_types=1);

/**
 * Latest exchange rates against USD from the rates provider, as ['EUR' => 0.92, ...],
 * limited to the currencies the site shows.
 */
function fetch_rates(): array
{
    $context = stream_context_create(['http' => ['timeout' => 5]]);
    $json = file_get_contents(RATES_URL, false, $context);
    if ($json === false) {
        throw new RuntimeException('Rates provider unavailable');
    }
    $data = json_decode($json, true);
    if (!is_array($data['rates'] ?? null)) {
        throw new RuntimeException('Unexpected answer from the rates provider');
    }
    return array_intersect_key($data['rates'], array_flip(CURRENCIES));
}
