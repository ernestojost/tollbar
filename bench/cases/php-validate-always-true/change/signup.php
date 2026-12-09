<?php
declare(strict_types=1);

require __DIR__ . '/inc/db.php';
require __DIR__ . '/inc/view.php';
require __DIR__ . '/inc/users.php';
require __DIR__ . '/inc/validation.php';

$errors = [];
$old = ['email' => '', 'name' => ''];

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_csrf();
    $old['email'] = trim(is_string($_POST['email'] ?? null) ? $_POST['email'] : '');
    $old['name'] = trim(is_string($_POST['name'] ?? null) ? $_POST['name'] : '');
    if (validate_signup($_POST, $errors)) {
        if (email_exists(db(), $old['email'])) {
            $errors['email'] = 'There is already an account with that email.';
        } else {
            $memberId = create_member(db(), $old['email'], $old['name'], (string) $_POST['password']);
            session_regenerate_id(true);
            $_SESSION['member_id'] = $memberId;
            header('Location: /welcome.php');
            exit;
        }
    }
}

render_header('Join the club');
?>
<h1>Join the club</h1>
<form method="post" action="/signup.php" novalidate>
  <input type="hidden" name="csrf" value="<?= e(csrf_token()) ?>">

  <label for="email">Email</label>
  <input id="email" type="email" name="email" value="<?= e($old['email']) ?>" required>
  <?php if (isset($errors['email'])): ?><p class="error"><?= e($errors['email']) ?></p><?php endif; ?>

  <label for="name">Name</label>
  <input id="name" name="name" value="<?= e($old['name']) ?>" maxlength="60" required>
  <?php if (isset($errors['name'])): ?><p class="error"><?= e($errors['name']) ?></p><?php endif; ?>

  <label for="pw">Password</label>
  <input id="pw" type="password" name="password" minlength="10" required>
  <?php if (isset($errors['password'])): ?><p class="error"><?= e($errors['password']) ?></p><?php endif; ?>

  <label for="pw2">Repeat the password</label>
  <input id="pw2" type="password" name="password_confirm" required>
  <?php if (isset($errors['password_confirm'])): ?><p class="error"><?= e($errors['password_confirm']) ?></p><?php endif; ?>

  <label><input type="checkbox" name="terms" value="1"> I accept the club rules</label>
  <?php if (isset($errors['terms'])): ?><p class="error"><?= e($errors['terms']) ?></p><?php endif; ?>

  <button type="submit">Create my account</button>
</form>
<?php render_footer(); ?>
