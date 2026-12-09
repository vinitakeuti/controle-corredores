import { NextResponse } from "next/server";
import { PaymentMethod, UserRole } from "@/generated/prisma/enums";
import { cancelAsaasAutomaticPixAuthorization } from "@/lib/asaas";
import { getCurrentUser } from "@/lib/auth";
import { parseAllowedMethods, parseAmountCents } from "@/lib/billing";
import { planTotalCents, subscriptionChargeCents } from "@/lib/plan-billing";
import { parsePlanName, parsePlanPeriod, planDisplayName } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!isSameOrigin(request)) return NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() });
    const user = await getCurrentUser();
    if (!user || user.role !== UserRole.ADMIN) return NextResponse.json({ error: "Apenas administradores podem editar planos" }, { status: 403, headers: noStoreHeaders() });
    const { id } = await context.params;
    const body = await request.json() as Record<string, unknown>;
    const current = await prisma.plan.findUnique({ where: { id }, include: { service: { select: { name: true } } } });
    if (!current) return NextResponse.json({ error: "Plano não encontrado." }, { status: 404, headers: noStoreHeaders() });
    // Oculto e cortesia são definidos na criação. Na cortesia só mudam nome e situação.
    const locked = current.isCourtesy;
    const priceCents = locked || body.priceCents === undefined ? current.priceCents : parseAmountCents(body.priceCents);
    const period = locked || body.period === undefined ? current.period : parsePlanPeriod(body.period);
    const active = body.active === undefined ? current.active : body.active === true;
    const allowedMethods = locked || body.allowedMethods === undefined ? current.allowedMethods : parseAllowedMethods(body.allowedMethods);
    const automaticPixEnabled = locked || body.automaticPixEnabled === undefined ? current.automaticPixEnabled : body.automaticPixEnabled === true;
    const isFeatured = !current.isHidden && (body.isFeatured === undefined ? current.isFeatured : body.isFeatured === true);
    const name = current.isHidden && body.name !== undefined ? parsePlanName(body.name) : current.name;
    if (current.isHidden && !name) return NextResponse.json({ error: "Dê um nome ao plano oculto (de 2 a 60 caracteres)." }, { status: 400, headers: noStoreHeaders() });
    if (priceCents === null || !period || !allowedMethods) return NextResponse.json({ error: "Informe período, valor e pelo menos um método de pagamento." }, { status: 400, headers: noStoreHeaders() });
    const nameChanged = name !== current.name;
    if (period !== current.period || nameChanged) {
      const duplicate = current.isHidden
        ? await prisma.plan.findFirst({ where: { id: { not: id }, serviceId: current.serviceId, isHidden: true, name: { equals: name!, mode: "insensitive" }, period }, select: { id: true } })
        : await prisma.plan.findFirst({ where: { id: { not: id }, serviceId: current.serviceId, isHidden: false, period }, select: { id: true } });
      if (duplicate) return NextResponse.json({ error: current.isHidden ? "Já existe um plano oculto com esse nome e período nesta categoria." : "Esse serviço já possui um plano para esse período." }, { status: 409, headers: noStoreHeaders() });
    }
    const priceChanged = priceCents !== current.priceCents;
    const periodChanged = period !== current.period;
    const methodsChanged = allowedMethods.length !== current.allowedMethods.length || allowedMethods.some((method) => !current.allowedMethods.includes(method));
    const nextAutomaticPixEnabled = automaticPixEnabled;
    const automaticPixChanged = nextAutomaticPixEnabled !== current.automaticPixEnabled;
    const subscriptions = priceChanged || periodChanged || methodsChanged || automaticPixChanged ? await prisma.subscription.findMany({ where: { planId: id }, select: { id: true, userId: true, priceCents: true, hasCustomPrice: true, manualMonthlyBilling: true, asaasPixAuthorizationId: true, recurringEnabled: true } }) : [];
    const standardSubscriptions = subscriptions.filter((subscription) => !subscription.hasCustomPrice);
    const manualSubscriptions = subscriptions.filter((subscription) => subscription.manualMonthlyBilling);
    if (manualSubscriptions.length && !allowedMethods.includes(PaymentMethod.PIX)) {
      return NextResponse.json({ error: "Este plano possui alunos em cobrança mensal manual via Pix. Mantenha o Pix disponível ou desative essa condição no perfil desses alunos." }, { status: 400, headers: noStoreHeaders() });
    }
    const pixTermsChanged = priceChanged || periodChanged || automaticPixChanged;
    const authorizations = pixTermsChanged ? subscriptions.flatMap((subscription) => subscription.recurringEnabled && subscription.asaasPixAuthorizationId ? [subscription.asaasPixAuthorizationId] : []) : [];
    await Promise.all(authorizations.map((authorizationId) => cancelAsaasAutomaticPixAuthorization(authorizationId)));
    const plan = await prisma.$transaction(async (transaction) => {
      if (isFeatured) await transaction.plan.updateMany({ where: { serviceId: current.serviceId, id: { not: id }, isFeatured: true }, data: { isFeatured: false } });
      const updated = await transaction.plan.update({ where: { id }, data: { priceCents, period, name, active, allowedMethods, automaticPixEnabled: nextAutomaticPixEnabled, isFeatured }, include: { service: true } });
      // O nome do plano fica gravado na assinatura e no link: acompanha a edição.
      if (nameChanged || periodChanged) {
        const planName = planDisplayName(updated);
        await transaction.subscription.updateMany({ where: { planId: id }, data: { planName } });
        await transaction.paymentLink.updateMany({ where: { planId: id, status: "OPEN" }, data: { planName } });
      }
      if (subscriptions.length) {
        await transaction.subscription.updateMany({ where: { id: { in: subscriptions.map((subscription) => subscription.id) } }, data: { billingPeriod: period, ...(authorizations.length ? { asaasPixAuthorizationStatus: "CANCELLED", recurringEnabled: false, recurringMethod: null } : {}) } });
        await transaction.subscription.updateMany({ where: { id: { in: subscriptions.filter((subscription) => !subscription.manualMonthlyBilling).map((subscription) => subscription.id) } }, data: { allowedMethods, automaticPixEnabled: nextAutomaticPixEnabled } });
        await transaction.subscription.updateMany({ where: { id: { in: manualSubscriptions.map((subscription) => subscription.id) } }, data: { allowedMethods: [PaymentMethod.PIX], automaticPixEnabled: false } });
        if (standardSubscriptions.length) {
          await transaction.subscription.updateMany({ where: { id: { in: standardSubscriptions.map((subscription) => subscription.id) } }, data: { priceCents } });
        }
        await transaction.paymentLink.updateMany({ where: { userId: { in: subscriptions.filter((subscription) => !subscription.manualMonthlyBilling).map((subscription) => subscription.userId) }, planId: id, status: "OPEN" }, data: { amountCents: planTotalCents(priceCents, period), allowedMethods } });
        await Promise.all(subscriptions.filter((subscription) => subscription.hasCustomPrice).map((subscription) => transaction.paymentLink.updateMany({
          where: { userId: subscription.userId, planId: id, status: "OPEN" },
          data: { amountCents: subscriptionChargeCents(subscription.priceCents, period, subscription.manualMonthlyBilling), allowedMethods: subscription.manualMonthlyBilling ? [PaymentMethod.PIX] : allowedMethods },
        })));
        await Promise.all(manualSubscriptions.filter((subscription) => !subscription.hasCustomPrice).map((subscription) => transaction.paymentLink.updateMany({
          where: { userId: subscription.userId, planId: id, status: "OPEN" },
          data: { amountCents: subscriptionChargeCents(subscription.priceCents, period, true), allowedMethods: [PaymentMethod.PIX] },
        })));
      }
      return updated;
    });
    return NextResponse.json({ plan, updatedStudents: subscriptions.length, reauthorizationRequired: authorizations.length }, { headers: noStoreHeaders() });
  } catch (error) {
    console.error("plan update failed", error);
    return NextResponse.json({ error: "Não foi possível atualizar o plano." }, { status: 400, headers: noStoreHeaders() });
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!isSameOrigin(request)) return NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() });
    const user = await getCurrentUser();
    if (!user || user.role !== UserRole.ADMIN) return NextResponse.json({ error: "Apenas administradores podem excluir planos" }, { status: 403, headers: noStoreHeaders() });
    const { id } = await context.params;
    const plan = await prisma.plan.findUnique({ where: { id }, select: { id: true, subscriptions: { where: { status: { in: ["ACTIVE", "PAST_DUE", "INCOMPLETE"] } }, select: { id: true }, take: 1 }, paymentLinks: { where: { status: "OPEN" }, select: { id: true }, take: 1 } } });
    if (!plan) return NextResponse.json({ error: "Plano não encontrado." }, { status: 404, headers: noStoreHeaders() });
    if (plan.subscriptions.length || plan.paymentLinks.length) return NextResponse.json({ error: "Este plano está vinculado a alunos ou links abertos. Pause-o para impedir novas escolhas e mantenha as cobranças atuais seguras." }, { status: 409, headers: noStoreHeaders() });
    await prisma.plan.delete({ where: { id } });
    return NextResponse.json({ deleted: true }, { headers: noStoreHeaders() });
  } catch {
    return NextResponse.json({ error: "Não foi possível excluir o plano." }, { status: 400, headers: noStoreHeaders() });
  }
}
