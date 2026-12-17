import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { UserRole } from "@/generated/prisma/enums";
import { verifyCredentialsIncludingInactive } from "@/lib/auth";
import { planSituationLabel } from "@/lib/plan-situation";
import { prisma } from "@/lib/prisma";

const MAX_BODY_BYTES = 8_192;

function secretMatches(received: string | null, expected: string) {
  if (!received) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

// Ficha do Lab Verão (pacelabcoaching.com/lab-verao): o evento é só para alunos, que entram com a conta do app.
// Só o servidor do Lab Verão chama esta rota, com o segredo compartilhado. Ela confere a senha de uma conta de
// aluno e devolve os dados da inscrição (nome, e-mail, telefone, CPF), se a conta está ativa e a situação do plano.
// Conta inativa também volta, com active: false, para a ficha dizer que a conta está inativa em vez de
// "senha errada"; quem decide se ela se inscreve é o Lab Verão.
export async function POST(request: Request) {
  const sharedSecret = process.env.LAB_VERAO_AUTH_SHARED_SECRET;
  if (!sharedSecret) return NextResponse.json({ error: "Integração do Lab Verão indisponível." }, { status: 503 });
  if (!secretMatches(request.headers.get("x-lab-verao-auth-secret"), sharedSecret)) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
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

  return NextResponse.json(
    {
      user: { id: user.id, name: user.name, email: user.email, phone: user.phone ?? "", cpf: user.cpf ?? "" },
      active: user.active,
      situation: planSituationLabel({ active: user.active, subscription }, new Date()),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
