import { SubscriptionStatus, type Subscription } from "@/generated/prisma/browser";
import { subscriptionLabel } from "@/lib/format";

type PlanSubscription = Pick<Subscription, "status" | "nextBillingAt" | "frozenAt" | "isCourtesy">;

// Mesma regra do filtro "Em atraso": status em atraso ou vencimento já passado.
// Sem isso, uma assinatura ainda marcada como ativa, mas vencida, aparecia como "Em dia".
export function isSubscriptionOverdue(subscription: Pick<Subscription, "status" | "nextBillingAt"> | null | undefined, now: Date) {
  return Boolean(subscription && (subscription.status === SubscriptionStatus.PAST_DUE || (subscription.nextBillingAt && subscription.nextBillingAt < now)));
}

/**
 * Situação do plano como a equipe vê em Analisar dados: "Inativo", "Sem assinatura", "Congelado",
 * "Cortesia ativa", "Aguardando pagamento", "Em atraso", "Em dia" ou "Cancelada".
 * Analisar dados e o valor de aluno do HYROX usam esta mesma função.
 */
export function planSituationLabel(student: { active: boolean; subscription: PlanSubscription | null }, now: Date) {
  const subscription = student.subscription;
  if (!student.active) return "Inativo";
  if (!subscription) return "Sem assinatura";
  if (subscription.frozenAt) return "Congelado";
  if (subscription.isCourtesy) return "Cortesia ativa";
  if (subscription.status === SubscriptionStatus.INCOMPLETE) return "Aguardando pagamento";
  if (isSubscriptionOverdue(subscription, now)) return subscriptionLabel(SubscriptionStatus.PAST_DUE);
  return subscriptionLabel(subscription.status);
}

// Valor de aluno nas planilhas de HYROX (decidido em 2026-12-08): plano em dia ou cortesia ativa.
// Congelado, em atraso, aguardando pagamento, cancelado, sem assinatura e inativo pagam o valor cheio.
const HYROX_STUDENT_SITUATIONS = new Set([subscriptionLabel(SubscriptionStatus.ACTIVE), "Cortesia ativa"]);

export function hyroxStudentPlan(student: { active: boolean; subscription: PlanSubscription | null }, now = new Date()) {
  const situation = planSituationLabel(student, now);
  return { situation, eligible: HYROX_STUDENT_SITUATIONS.has(situation) };
}
