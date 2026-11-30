import { GeocodedPlace } from '../types/logistics';

export async function geocodeZambiaPlace(
  query: string,
  signal?: AbortSignal
): Promise<GeocodedPlace[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const res = await fetch('/api/geocode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ query: trimmed }),
  });

  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { results?: GeocodedPlace[] };
  return Array.isArray(data.results) ? data.results : [];
}
