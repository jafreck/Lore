export function buildPayload(token: string): string {
  return formatHeader(token);
}

function formatHeader(token: string): string {
  return `Bearer ${token}`;
}
