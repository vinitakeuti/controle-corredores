import { NextResponse } from "next/server";
import { PaymentLinkStatus, UserRole } from "@/generated/prisma/enums";
import { cancelAsaasAutomaticPixAuthorization } from "@/lib/asaas";
import { getCurrentUser } from "@/lib/auth";
import { planDisplayName } from "@/lib/plans";
import { planTotalCents } from "@/lib/plan-billing";
import { prisma } from "@/lib/prisma";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

export async function PATCH(request: Request) {
  try {
    if (!isSameOrigin(request)) return NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() });
    const user = await getCurrentUser();
    if (!user || user.role !== UserRole.STUDENT) return NextResponse.json({ error: "Apenas alunos podem escolher um plano" }, { status: 403, headers: noStoreHeaders() });
    const body = await request.json() as Record<string, unknown>;
    const planId = typeof body.planId === "string" ? body.planId : "";
    const [plan, subscription] = await Promise.all([
      // Plano oculto nunca é escolhido pelo aluno: só a equipe aplica.
      prisma.plan.findFirst({ where: { id: planId, active: true, isHidden: false, service: { active: true } }, include: { service: true } }),
      prisma.subscription.findUnique({ where: { userId: user.id }, include: { plan: { select: { isHidden: true } } } }),
    ]);
    if (!plan || !subscription) return NextResponse.json({ error: "Plano ou assinatura não encontrados." }, { status: 404, headers: noStoreHeaders() });
    if (subscription.isCourtesy) return NextResponse.json({ error: "Sua cortesia está ativa. Fale com a Pace Lab caso precise alterar o plano." }, { status: 409, headers: noStoreHeaders() });
    if (subscription.frozenAt) return NextResponse.json({ error: "Seu plano está congelado. Fale com a Pace Lab caso precise alterar o plano." }, { status: 409, headers: noStoreHeaders() });
    if (subscription.plan?.isHidden && subscription.planId !== plan.id) return NextResponse.json({ error: "Seu plano é uma condição especial da Pace Lab. Fale com a equipe para trocar." }, { status: 409, headers: noStoreHeaders() });
    const termsChanged = subscription.priceCents !== plan.priceCents
      || subscription.billingPeriod !== plan.period
      || subscription.manualMonthlyBilling
      || subscription.automaticPixEnabled !== plan.automaticPixEnabled
      || subscription.allowedMethods.length !== plan.allowedMethods.length
      || plan.allowedMethods.some((method) => !subscription.allowedMethods.includes(method));
    const shouldCancelPix = termsChanged && subscription.recurringEnabled && Boolean(subscription.asaasPixAuthorizationId);
    if (shouldCancelPix && subscription.asaasPixAuthorizationId) await cancelAsaasAutomaticPixAuthorization(subscription.asaasPixAuthorizationId);
    const planName = planDisplayName(plan);
    await prisma.$transaction(async (transaction) => {
      await transaction.subscription.update({ where: { id: subscription.id }, data: { planId: plan.id, planName, priceCents: plan.priceCents, billingPeriod: plan.period, allowedMethods: plan.allowedMethods, automaticPixEnabled: plan.automaticPixEnabled, hasCustomPrice: false, manualMonthlyBilling: false, ...(shouldCancelPix ? { asaasPixAuthorizationStatus: "CANCELLED", recurringEnabled: false, recurringMethod: null } : {}) } });
      await transaction.paymentLink.updateMany({ where: { userId: user.id, status: PaymentLinkStatus.OPEN }, data: { planId: plan.id, planName, amountCents: planTotalCents(plan.priceCents, plan.period), allowedMethods: plan.allowedMethods } });
    });
    return NextResponse.json({ ok: true, planName, reauthorizationRequired: shouldCancelPix }, { headers: noStoreHeaders() });
  } catch (error) {
    console.error("student plan selection failed", error);
    return NextResponse.json({ error: "Não foi possível atualizar seu plano." }, { status: 502, headers: noStoreHeaders() });
  }
}
