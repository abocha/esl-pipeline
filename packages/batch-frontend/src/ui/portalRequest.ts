export async function portalRequest<T>(
  path: string,
  method = 'GET',
  body?: object,
  signal?: AbortSignal,
) {
  const response = await fetch('/api/student/' + path, {
    method,
    signal,
    cache: 'no-store',
    ...(body
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  if (!response.ok) throw new Error(String(response.status));
  return (response.status === 204 ? null : await response.json()) as T;
}
