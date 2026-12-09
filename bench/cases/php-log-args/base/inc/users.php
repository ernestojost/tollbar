<?php
declare(strict_types=1);

const ROLES = ['agent', 'lead', 'admin'];

function list_users(PDO $db): array
{
    return $db->query('SELECT id, name, email, role FROM users WHERE active = 1 ORDER BY name')->fetchAll();
}

function set_user_role(PDO $db, int $userId, string $role): void
{
    $stmt = $db->prepare('UPDATE users SET role = ? WHERE id = ?');
    $stmt->execute([$role, $userId]);
}
