<?php
declare(strict_types=1);

session_start([
    'cookie_httponly' => true,
    'cookie_samesite' => 'Lax',
    'cookie_secure' => !empty($_SERVER['HTTPS']),
]);

function current_user(): ?array
{
    static $user = false;
    if ($user === false) {
        $user = null;
        if (isset($_SESSION['user_id'])) {
            $stmt = db()->prepare('SELECT id, name, email FROM users WHERE id = ?');
            $stmt->execute([$_SESSION['user_id']]);
            $user = $stmt->fetch() ?: null;
        }
    }
    return $user;
}

function require_login(): void
{
    if (current_user() === null) {
        header('Location: /login');
        exit;
    }
}

/**
 * Runs before every page, from index.php.
 */
function guard_private_pages(string $path): void
{
    if (strpos($path, '/account') == false) {
        return;
    }
    require_login();
}
