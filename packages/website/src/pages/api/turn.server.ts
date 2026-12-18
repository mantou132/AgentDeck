const DEFAULT_TTL_SECONDS = 3600;

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!keyId || !apiToken) {
    return json({ error: 'TURN service is not configured' }, 503);
  }

  const parsedTtl = Number(process.env.TURN_TTL_SECONDS);
  const ttl = Number.isFinite(parsedTtl) && parsedTtl >= 60 && parsedTtl <= 86400 ? parsedTtl : DEFAULT_TTL_SECONDS;

  try {
    const upstream = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttl }),
      },
    );

    if (!upstream.ok) {
      return json({ error: 'Failed to issue TURN credentials' }, 502);
    }

    const data = (await upstream.json()) as { iceServers?: unknown };
    return json({ iceServers: Array.isArray(data.iceServers) ? data.iceServers : [] });
  } catch {
    return json({ error: 'Failed to reach TURN provider' }, 502);
  }
}
