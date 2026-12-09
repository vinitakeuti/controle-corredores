import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { UserRole } from "@/generated/prisma/enums";
import { verifyCredentialsIncludingInactive } from "@/lib/auth";
import { hyroxStudentPlan } from "@/lib/plan-situation";
import { prisma } from "@/lib/prisma";

const MAX_BODY_BYTES = 8_192;

function secretMatches(received: string | null, expected: string) {
  if (!received) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

// Ficha do HYROX (pacelabcoaching.com/hyrox): o aluno entra com a conta do app para pagar o valor de aluno.
// Só o servidor do HYROX chama esta rota, com o segredo compartilhado. Ela confere a senha e devolve
// os dados para preencher a ficha e a situação do plano (a mesma de Analisar dados).
// Conta inativa também entra: os dados preenchem a ficha, e a situação "Inativo" paga o valor cheio.
export async function POST(request: Request) {
  const sharedSecret = process.env.HYROX_AUTH_SHARED_SECRET;
  if (!sharedSecret) return NextResponse.json({ error: "Integração do HYROX indisponível." }, { status: 503 });
  if (!secretMatches(request.headers.get("x-hyrox-auth-secret"), sharedSecret)) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return NextResponse.json({ error: "Formato inválido." }, { status: 415 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return NextResponse.json({ error: "Requisição muito grande." }, { status: 413 });

  const body = await request.json().catch(() => null);
  const email = body && typeof body === "object" && typeof (body as Record<string, unknown>).email === "string" ? (body as Record<string, string>).email : "";
  const password = body && typeof body === "object" && typeof (body as Record<string, unknown>).password === "string" ? (body as Record<string, string>).password : "";
  if (!email || !password || email.length > 254 || password.length > 128) return NextResponse.json({ error: "E-mail ou senha não conferem." }, { status: 401 });

  const user = await verifyCredentialsIncludingInactive(email, password);
  if (!user) return NextResponse.json({ error: "E-mail ou senha não conferem." }, { status: 401 });
  if (user.role !== UserRole.STUDENT) return NextResponse.json({ error: "Esta conta não é de aluno." }, { status: 403 });

  const subscription = await prisma.subscription.findUnique({
    where: { userId: user.id },
    select: { status: true, nextBillingAt: true, frozenAt: true, isCourtesy: true },
  });
  const plan = hyroxStudentPlan({ active: user.active, subscription });

  return NextResponse.json(
    { user: { id: user.id, name: user.name, email: user.email, phone: user.phone ?? "", cpf: user.cpf ?? "" }, plan },
    { headers: { "Cache-Control": "no-store" } },
  );
}
