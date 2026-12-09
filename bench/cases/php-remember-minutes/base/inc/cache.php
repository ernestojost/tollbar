<?php
declare(strict_types=1);

/**
 * File cache for slow lookups, stored as JSON under CACHE_DIR.
 *
 * Returns the value cached under $key if it was stored less than $minutes minutes ago;
 * otherwise calls $compute, stores what it returns and returns it.
 */
function cache_remember(string $key, int $minutes, callable $compute): mixed
{
    $file = CACHE_DIR . '/' . hash('sha256', $key) . '.json';
    if (is_file($file) && filemtime($file) > time() - $minutes * 60) {
        $raw = file_get_contents($file);
        if ($raw !== false) {
            return json_decode($raw, true);
        }
    }
    $value = $compute();
    if (!is_dir(CACHE_DIR)) {
        mkdir(CACHE_DIR, 0775, true);
    }
    file_put_contents($file, json_encode($value), LOCK_EX);
    return $value;
}

function cache_forget(string $key): void
{
    $file = CACHE_DIR . '/' . hash('sha256', $key) . '.json';
    if (is_file($file)) {
        unlink($file);
    }
}
