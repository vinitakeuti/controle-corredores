import { NextResponse } from "next/server";
import { UserRole } from "@/generated/prisma/enums";
import { getCurrentUser } from "@/lib/auth";
import { deletePaymentRefund, registerPaymentRefund, RefundError } from "@/lib/payment-refunds";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

// Estornos mexem no financeiro: só administradores registram ou desfazem.
async function authorize(request: Request, withBody: boolean) {
  if (!isSameOrigin(request)) return { error: NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() }) };
  const user = await getCurrentUser();
  if (!user || user.role !== UserRole.ADMIN) return { error: NextResponse.json({ error: "Só administradores podem registrar estornos." }, { status: 403, headers: noStoreHeaders() }) };
  if (!withBody) return { user, input: {} as Record<string, unknown> };
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return { error: NextResponse.json({ error: "Formato inválido" }, { status: 415, headers: noStoreHeaders() }) };
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: NextResponse.json({ error: "Dados inválidos." }, { status: 400, headers: noStoreHeaders() }) };
  return { user, input: body as Record<string, unknown> };
}

function failure(error: unknown) {
  if (error instanceof RefundError) return NextResponse.json({ error: error.message }, { status: error.status, headers: noStoreHeaders() });
  console.error("payment refund failed", error);
  return NextResponse.json({ error: "Não foi possível registrar o estorno." }, { status: 500, headers: noStoreHeaders() });
}

// Registra um estorno já feito no gateway e, se pedido, encerra o plano do aluno.
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authorize(request, true);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;
  try {
    const result = await registerPaymentRefund({
      studentId: id,
      paymentId: auth.input.paymentId,
      amountCents: auth.input.amountCents,
      refundedOn: auth.input.refundedOn,
      reason: auth.input.reason,
      plan: auth.input.plan,
      actor: { id: auth.user.id, name: auth.user.name },
    });
    return NextResponse.json({ ok: true, refundId: result.refund.id, remainingCents: result.remainingCents, planEnded: result.planEnded }, { status: 201, headers: noStoreHeaders() });
  } catch (error) {
    return failure(error);
  }
}

// Desfaz um registro feito por engano (?refundId=).
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authorize(request, false);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;
  try {
    await deletePaymentRefund({ studentId: id, refundId: new URL(request.url).searchParams.get("refundId") });
    return NextResponse.json({ ok: true }, { headers: noStoreHeaders() });
  } catch (error) {
    return failure(error);
  }
}
