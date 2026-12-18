import { NextResponse } from "next/server";
import { getCurrentUser, isStaffRole } from "@/lib/auth";
import { AUTHORIZE_FIELDS, authorizationDeniedUrl, issueAuthorizationCode, oauthOrigin, validateAuthorizeRequest, type OAuthParams } from "@/lib/mcp/oauth";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

/**
 * Decisão da tela de consentimento (/oauth/autorizar): permitir ou recusar. O pedido é conferido de novo antes de emitir o
 * código. Responde o endereço de volta ao Claude em JSON e a tela navega até ele: a política de segurança da gestão
 * (form-action 'self') bloquearia um formulário que redirecionasse para outro domínio.
 */
export async function POST(request: Request) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() });
  const user = await getCurrentUser();
  if (!user || !isStaffRole(user.role)) return NextResponse.json({ error: "Entre com uma conta da equipe para autorizar." }, { status: 401, headers: noStoreHeaders() });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Dados inválidos." }, { status: 400, headers: noStoreHeaders() });
  const params: OAuthParams = Object.fromEntries(AUTHORIZE_FIELDS.map((field) => [field, typeof body[field] === "string" ? body[field] as string : undefined]));
  const origin = oauthOrigin(request.headers);
  const check = await validateAuthorizeRequest(params, origin);
  if (!check.ok) {
    if ("redirect" in check) return NextResponse.json({ redirectTo: check.redirect }, { headers: noStoreHeaders() });
    return NextResponse.json({ error: check.fatal }, { status: 400, headers: noStoreHeaders() });
  }
  if (body.decisao !== "permitir") return NextResponse.json({ redirectTo: authorizationDeniedUrl(check.request, origin) }, { headers: noStoreHeaders() });
  return NextResponse.json({ redirectTo: await issueAuthorizationCode(check.request, user.id, origin) }, { headers: noStoreHeaders() });
}
