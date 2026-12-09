<?php
declare(strict_types=1);

require __DIR__ . '/../inc/db.php';
require __DIR__ . '/../inc/auth.php';
require __DIR__ . '/../inc/users.php';
require __DIR__ . '/../inc/audit.php';

$admin = require_admin();

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_csrf();
    $userId = filter_input(INPUT_POST, 'user_id', FILTER_VALIDATE_INT);
    $role = filter_input(INPUT_POST, 'role');
    if (!$userId || !in_array($role, ROLES, true)) {
        http_response_code(400);
        exit('Invalid request');
    }
    if ($userId === (int) $admin['id']) {
        http_response_code(400);
        exit('You cannot change your own role');
    }
    set_user_role(db(), $userId, $role);
    audit_log('role_changed', $admin['id'], ['user_id' => $userId, 'role' => $role]);
    header('Location: /admin/users.php?saved=1');
    exit;
}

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
  <?php if (isset($_GET['saved'])): ?><p class="notice">Role updated.</p><?php endif; ?>
  <table>
    <tr><th>Name</th><th>Email</th><th>Role</th></tr>
    <?php foreach ($users as $user): ?>
      <tr>
        <td><?= htmlspecialchars($user['name']) ?></td>
        <td><?= htmlspecialchars($user['email']) ?></td>
        <td>
          <?php if ((int) $user['id'] === (int) $admin['id']): ?>
            <?= htmlspecialchars($user['role']) ?>
          <?php else: ?>
            <form method="post" action="/admin/users.php">
              <input type="hidden" name="csrf" value="<?= htmlspecialchars(csrf_token()) ?>">
              <input type="hidden" name="user_id" value="<?= (int) $user['id'] ?>">
              <select name="role" aria-label="Role for <?= htmlspecialchars($user['name']) ?>">
                <?php foreach (ROLES as $option): ?>
                  <option value="<?= $option ?>"<?= $option === $user['role'] ? ' selected' : '' ?>><?= ucfirst($option) ?></option>
                <?php endforeach; ?>
              </select>
              <button type="submit">Save</button>
            </form>
          <?php endif; ?>
        </td>
      </tr>
    <?php endforeach; ?>
  </table>
</body>
</html>
