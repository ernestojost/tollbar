<?php
declare(strict_types=1);

require __DIR__ . '/config.php';
?>
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Quick currency converter</title>
</head>
<body>
  <h1>Currency converter</h1>
  <form id="convert">
    <input id="amount" type="number" min="0" step="0.01" value="100" aria-label="Amount">
    <select id="from" aria-label="From">
      <?php foreach (CURRENCIES as $code): ?>
        <option><?= htmlspecialchars($code) ?></option>
      <?php endforeach; ?>
    </select>
    <select id="to" aria-label="To">
      <?php foreach (CURRENCIES as $code): ?>
        <option<?= $code === 'EUR' ? ' selected' : '' ?>><?= htmlspecialchars($code) ?></option>
      <?php endforeach; ?>
    </select>
    <output id="result"></output>
  </form>
  <script>
    const form = document.getElementById('convert');
    let rates = null;
    function update() {
      if (!rates) return;
      const amount = Number(document.getElementById('amount').value) || 0;
      const from = document.getElementById('from').value;
      const to = document.getElementById('to').value;
      const value = (amount / rates[from]) * rates[to];
      document.getElementById('result').textContent = value.toFixed(2) + ' ' + to;
    }
    fetch('/api/rates.php')
      .then((r) => r.json())
      .then((data) => {
        rates = data.rates;
        update();
      });
    form.addEventListener('input', update);
  </script>
</body>
</html>
