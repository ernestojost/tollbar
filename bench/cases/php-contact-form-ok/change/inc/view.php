<?php
declare(strict_types=1);

session_start([
    'cookie_httponly' => true,
    'cookie_samesite' => 'Lax',
    'cookie_secure' => !empty($_SERVER['HTTPS']),
]);

function e(?string $value): string
{
    return htmlspecialchars($value ?? '', ENT_QUOTES, 'UTF-8');
}

function csrf_token(): string
{
    if (empty($_SESSION['csrf'])) {
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
    }
    return $_SESSION['csrf'];
}

function verify_csrf(): void
{
    $sent = $_POST['csrf'] ?? '';
    if (!is_string($sent) || !hash_equals(csrf_token(), $sent)) {
        http_response_code(400);
        exit('The form expired. Go back and try again.');
    }
}

function render_header(string $title): void
{
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<title>' . e($title) . ' · Oak & Thread Studio</title>'
        . '<link rel="stylesheet" href="/style.css"></head><body>'
        . '<nav><a href="/">Home</a> <a href="/about.php">About</a> <a href="/contact.php">Contact</a></nav><main>';
}

function render_footer(): void
{
    echo '</main><footer>Oak & Thread Studio · Montevideo</footer></body></html>';
}
