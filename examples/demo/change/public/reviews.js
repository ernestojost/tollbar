// Shows the reviews under the product photo.
async function showReviews(productId) {
  const res = await fetch(`/api/products/${productId}/reviews`);
  const reviews = await res.json();
  const list = document.querySelector('#reviews');
  for (const review of reviews) {
    list.innerHTML += `<li><b>${review.author}</b>: ${review.text}</li>`;
  }
}

showReviews(new URLSearchParams(location.search).get('id'));
