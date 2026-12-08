// The product page: name, price and the "add to cart" button.
async function showProduct(productId) {
  const res = await fetch(`/api/products/${productId}`);
  const product = await res.json();
  document.querySelector('#name').textContent = product.name;
  document.querySelector('#price').textContent = `$${(product.price_cents / 100).toFixed(2)}`;
}

showProduct(new URLSearchParams(location.search).get('id'));
