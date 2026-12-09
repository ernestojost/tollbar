<?php
declare(strict_types=1);

require __DIR__ . '/inc/db.php';
require __DIR__ . '/inc/auth.php';

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$path = rtrim($path, '/') ?: '/';

$routes = [
    '/' => 'home.php',
    '/login' => 'login.php',
    '/account' => 'account.php',
];

if (!isset($routes[$path])) {
    http_response_code(404);
    echo 'Page not found';
    exit;
}

guard_private_pages($path);

require __DIR__ . '/pages/' . $routes[$path];
