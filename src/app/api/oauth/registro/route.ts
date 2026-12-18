import { oauthJson, oauthPreflight, registerClient } from "@/lib/mcp/oauth";
import { checkOAuthRegistrationRateLimit } from "@/lib/rate-limit";

/** Registro dinâmico de cliente OAuth (RFC 7591), usado pelo Claude ao adicionar o conector. */
export async function POST(request: Request) {
  const limit = checkOAuthRegistrationRateLimit(request);
  if (!limit.allowed) {
    const reply = oauthJson({ status: 429, body: { error: "temporarily_unavailable", error_description: "Registros demais deste endereço. Tente mais tarde." } });
    reply.headers.set("Retry-After", String(limit.retryAfterSeconds));
    return reply;
  }
  const text = await request.text().catch(() => "");
  if (text.length > 16_000) return oauthJson({ status: 413, body: { error: "invalid_client_metadata", error_description: "Corpo grande demais." } });
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* registerClient responde o erro */ }
  return oauthJson(await registerClient(body));
}

export const OPTIONS = oauthPreflight;
