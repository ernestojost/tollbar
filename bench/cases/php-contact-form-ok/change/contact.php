<?php
declare(strict_types=1);

require __DIR__ . '/inc/db.php';
require __DIR__ . '/inc/view.php';

$form = ['name' => '', 'email' => '', 'message' => ''];
$errors = [];
$sent = false;

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_csrf();
    foreach (array_keys($form) as $field) {
        $value = $_POST[$field] ?? '';
        $form[$field] = is_string($value) ? trim($value) : '';
    }

    if ($form['name'] === '' || mb_strlen($form['name']) > 100) {
        $errors['name'] = 'Please tell us your name (up to 100 characters).';
    }
    if (!filter_var($form['email'], FILTER_VALIDATE_EMAIL)) {
        $errors['email'] = 'That email address does not look right.';
    }
    if (mb_strlen($form['message']) < 10 || mb_strlen($form['message']) > 5000) {
        $errors['message'] = 'The message needs between 10 and 5000 characters.';
    }

    if (!$errors) {
        $stmt = db()->prepare('INSERT INTO contact_messages (name, email, message, created_at) VALUES (?, ?, ?, NOW())');
        $stmt->execute([$form['name'], $form['email'], $form['message']]);
        $sent = true;
        $form = ['name' => '', 'email' => '', 'message' => ''];
    }
}

render_header('Contact');
?>
<h1>Contact us</h1>
<?php if ($sent): ?>
  <p class="notice">Thanks! We got your message and will answer within two working days.</p>
<?php endif; ?>
<form method="post" action="/contact.php" novalidate>
  <input type="hidden" name="csrf" value="<?= e(csrf_token()) ?>">

  <label for="name">Name</label>
  <input id="name" name="name" value="<?= e($form['name']) ?>" maxlength="100" required>
  <?php if (isset($errors['name'])): ?><p class="error"><?= e($errors['name']) ?></p><?php endif; ?>

  <label for="email">Email</label>
  <input id="email" type="email" name="email" value="<?= e($form['email']) ?>" required>
  <?php if (isset($errors['email'])): ?><p class="error"><?= e($errors['email']) ?></p><?php endif; ?>

  <label for="message">What would you like to build?</label>
  <textarea id="message" name="message" rows="8" maxlength="5000" required><?= e($form['message']) ?></textarea>
  <?php if (isset($errors['message'])): ?><p class="error"><?= e($errors['message']) ?></p><?php endif; ?>

  <button type="submit">Send</button>
</form>
<?php render_footer(); ?>
