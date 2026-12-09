<?php
declare(strict_types=1);

require __DIR__ . '/../inc/db.php';
require __DIR__ . '/../inc/auth.php';
require __DIR__ . '/../inc/users.php';

$admin = require_admin();
$users = list_users(db());
?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Users · Helpdesk</title>
</head>
<body>
  <h1>Users</h1>
  <table>
    <tr><th>Name</th><th>Email</th><th>Role</th></tr>
    <?php foreach ($users as $user): ?>
      <tr>
        <td><?= htmlspecialchars($user['name']) ?></td>
        <td><?= htmlspecialchars($user['email']) ?></td>
        <td><?= htmlspecialchars($user['role']) ?></td>
      </tr>
    <?php endforeach; ?>
  </table>
</body>
</html>
