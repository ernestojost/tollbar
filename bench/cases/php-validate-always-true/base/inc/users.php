<?php
declare(strict_types=1);

function email_exists(PDO $db, string $email): bool
{
    $stmt = $db->prepare('SELECT 1 FROM members WHERE email = ?');
    $stmt->execute([strtolower($email)]);
    return (bool) $stmt->fetchColumn();
}

function create_member(PDO $db, string $email, string $name, string $plainPassword): int
{
    $stmt = $db->prepare('INSERT INTO members (email, name, password_hash, created_at) VALUES (?, ?, ?, NOW())');
    $stmt->execute([strtolower($email), $name, password_hash($plainPassword, PASSWORD_DEFAULT)]);
    return (int) $db->lastInsertId();
}
