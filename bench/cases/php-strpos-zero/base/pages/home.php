<?php $user = current_user(); ?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Riverside Print Shop</title>
</head>
<body>
  <h1>Riverside Print Shop</h1>
  <p>Posters, flyers and business cards, printed by Thursday.</p>
  <?php if ($user): ?>
    <p><a href="/account">Your orders</a></p>
  <?php else: ?>
    <p><a href="/login">Sign in</a> to see your orders.</p>
  <?php endif; ?>
</body>
</html>
