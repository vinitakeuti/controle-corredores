import { NextResponse } from "next/server";
import { canFreezePlan } from "@/lib/access-control";
import { getCurrentUser } from "@/lib/auth";
import { formatDate } from "@/lib/format";
import { cancelScheduledPlanFreeze, createPlanFreeze, PlanFreezeError, resumePlanFreeze, updateExpectedReturn } from "@/lib/plan-freeze";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

async function authorize(request: Request) {
  if (!isSameOrigin(request)) return { error: NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() }) };
  const user = await getCurrentUser();
  if (!user || !canFreezePlan(user)) return { error: NextResponse.json({ error: "Você não tem permissão para congelar planos." }, { status: 403, headers: noStoreHeaders() }) };
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return { error: NextResponse.json({ error: "Formato inválido" }, { status: 415, headers: noStoreHeaders() }) };
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: NextResponse.json({ error: "Dados inválidos." }, { status: 400, headers: noStoreHeaders() }) };
  return { user, input: body as Record<string, unknown> };
}

function failure(error: unknown) {
  if (error instanceof PlanFreezeError) return NextResponse.json({ error: error.message }, { status: error.status, headers: noStoreHeaders() });
  console.error("plan freeze failed", error);
  return NextResponse.json({ error: "Não foi possível atualizar o congelamento do plano." }, { status: 500, headers: noStoreHeaders() });
}

// Congela o plano (agora, numa data passada ou agendado).
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authorize(request);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;
  try {
    const result = await createPlanFreeze({ studentId: id, startKey: auth.input.startDate, expectedEndKey: auth.input.expectedEndDate ?? null, reason: auth.input.reason, actorName: auth.user.name });
    return NextResponse.json(result, { headers: noStoreHeaders() });
  } catch (error) {
    return failure(error);
  }
}

// Descongela, altera a previsão de volta ou cancela um congelamento agendado.
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await authorize(request);
  if ("error" in auth) return auth.error;
  const { id } = await context.params;
  try {
    if (auth.input.action === "resume") {
      const nextBillingAt = await resumePlanFreeze({ studentId: id, returnKey: auth.input.returnDate, actorName: auth.user.name });
      return NextResponse.json({ ok: true, nextBillingAt: nextBillingAt.toISOString(), nextBillingLabel: formatDate(nextBillingAt) }, { headers: noStoreHeaders() });
    }
    if (auth.input.action === "update-return") {
      await updateExpectedReturn({ studentId: id, expectedEndKey: auth.input.expectedEndDate ?? null });
      return NextResponse.json({ ok: true }, { headers: noStoreHeaders() });
    }
    if (auth.input.action === "cancel") {
      await cancelScheduledPlanFreeze({ studentId: id, actorName: auth.user.name });
      return NextResponse.json({ ok: true }, { headers: noStoreHeaders() });
    }
    return NextResponse.json({ error: "Ação inválida." }, { status: 400, headers: noStoreHeaders() });
  } catch (error) {
    return failure(error);
  }
}
