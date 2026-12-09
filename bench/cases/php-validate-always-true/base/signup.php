<?php
declare(strict_types=1);

require __DIR__ . '/inc/db.php';
require __DIR__ . '/inc/view.php';
require __DIR__ . '/inc/users.php';

$error = null;
$old = ['email' => '', 'name' => ''];

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_csrf();
    $old['email'] = trim((string) ($_POST['email'] ?? ''));
    $old['name'] = trim((string) ($_POST['name'] ?? ''));
    $plainPassword = (string) ($_POST['password'] ?? '');
    if (!filter_var($old['email'], FILTER_VALIDATE_EMAIL) || $plainPassword === '') {
        $error = 'Please fill in your email and a password.';
    } elseif (email_exists(db(), $old['email'])) {
        $error = 'There is already an account with that email.';
    } else {
        $memberId = create_member(db(), $old['email'], $old['name'], $plainPassword);
        session_regenerate_id(true);
        $_SESSION['member_id'] = $memberId;
        header('Location: /welcome.php');
        exit;
    }
}

render_header('Join the club');
?>
<h1>Join the club</h1>
<?php if ($error): ?><p class="error"><?= e($error) ?></p><?php endif; ?>
<form method="post" action="/signup.php">
  <input type="hidden" name="csrf" value="<?= e(csrf_token()) ?>">
  <label for="email">Email</label>
  <input id="email" type="email" name="email" value="<?= e($old['email']) ?>" required>
  <label for="name">Name</label>
  <input id="name" name="name" value="<?= e($old['name']) ?>" required>
  <label for="pw">Password</label>
  <input id="pw" type="password" name="password" required>
  <button type="submit">Create my account</button>
</form>
<?php render_footer(); ?>
