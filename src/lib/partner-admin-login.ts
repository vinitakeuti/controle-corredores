import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { UserRole } from "@/generated/prisma/enums";
import { verifyCredentials } from "@/lib/auth";

const MAX_BODY_BYTES = 8_192;

function secretMatches(received: string | null, expected: string) {
  if (!received) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Login dos painéis parceiros (loja, HYROX, Lab Verão) com a conta da gestão: confere a senha
 * e devolve a pessoa só quando ela é administradora ou gerente ativa.
 * Cada painel usa o próprio segredo compartilhado, enviado no cabeçalho indicado.
 */
export async function partnerAdminLogin(request: Request, options: { secret: string | undefined; header: string; unavailable: string }) {
  const sharedSecret = options.secret;
  if (!sharedSecret) return NextResponse.json({ error: options.unavailable }, { status: 503 });
  if (!secretMatches(request.headers.get(options.header), sharedSecret)) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return NextResponse.json({ error: "Formato inválido." }, { status: 415 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return NextResponse.json({ error: "Requisição muito grande." }, { status: 413 });

  const body = await request.json().catch(() => null);
  const email = body && typeof body === "object" && typeof (body as Record<string, unknown>).email === "string" ? (body as Record<string, string>).email : "";
  const password = body && typeof body === "object" && typeof (body as Record<string, unknown>).password === "string" ? (body as Record<string, string>).password : "";
  if (email.length > 254 || password.length > 128) return NextResponse.json({ error: "Credenciais inválidas." }, { status: 401 });

  const user = await verifyCredentials(email, password);
  if (!user || (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER)) return NextResponse.json({ error: "Use uma conta ativa de administrador ou gerente." }, { status: 401 });

  return NextResponse.json({ user: { id: user.id, name: user.name, email: user.email } }, { headers: { "Cache-Control": "no-store" } });
}
