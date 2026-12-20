import { authFetch } from '../lib/facebookApi';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

export const AWARENESS_OPTIONS = [
  ['unaware', 'Unaware', 'does not name a problem'],
  ['problem_aware', 'Problem aware', 'names the pain'],
  ['solution_aware', 'Solution aware', 'knows fixes exist'],
  ['product_aware', 'Product aware', 'knows us or the offer'],
  ['most_aware', 'Most aware', 'just needs the deal'],
];

// Set (or, with level = null, clear) the awareness tag on one concept. Throws with the server's message.
export async function saveAwareness(adAccountId, concept, level) {
  const response = await authFetch(`${API_BASE}/winners/awareness`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ad_account_id: adAccountId, concept, level: level || null }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'Could not save the awareness tag.');
  return body;
}
