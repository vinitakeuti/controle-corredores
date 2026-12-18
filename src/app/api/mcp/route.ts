import { bearerChallenge, oauthOrigin, verifyAccessToken } from "@/lib/mcp/oauth";
import { handleMcp } from "@/lib/mcp/server";

/**
 * Servidor MCP da gestão (transporte HTTP, respostas JSON): https://gestao.pacelabcoaching.com/api/mcp.
 * O Claude entra por OAuth: sem token, o 401 aponta os metadados para ele descobrir onde a pessoa autoriza.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 240;
const MAX_BODY_BYTES = 256 * 1024;

function unauthorized(request: Request) {
  const invalidToken = Boolean(request.headers.get("authorization"));
  return Response.json({ error: invalidToken ? "Token inválido ou expirado." : "Não autorizado." }, { status: 401, headers: { "www-authenticate": bearerChallenge(oauthOrigin(request.headers), invalidToken), "cache-control": "no-store" } });
}

export async function POST(request: Request) {
  const caller = await verifyAccessToken(request.headers.get("authorization"));
  if (!caller) return unauthorized(request);
  const text = await request.text().catch(() => "");
  if (text.length > MAX_BODY_BYTES) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Mensagem grande demais." } }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } }, { status: 400 }); }
  const response = await handleMcp(body, caller);
  return response ? Response.json(response, { headers: { "cache-control": "no-store" } }) : new Response(null, { status: 202 });
}

/** Sem fluxo de eventos (SSE): o servidor só responde às chamadas. Sem token, responde 401 para o cliente descobrir o OAuth. */
export async function GET(request: Request) {
  if (!(await verifyAccessToken(request.headers.get("authorization")))) return unauthorized(request);
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}

export async function DELETE() {
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}
