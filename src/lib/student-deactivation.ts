import { PaymentLinkStatus, Prisma, SubscriptionStatus } from "@/generated/prisma/client";
import { cancelAsaasAutomaticPixAuthorization } from "@/lib/asaas";
import { closeOpenPlanFreezes } from "@/lib/plan-freeze";

type DeactivationSubscription = {
  id: string;
  asaasPixAuthorizationId: string | null;
  asaasPixAuthorizationStatus: string | null;
} | null | undefined;

// Inativação do aluno (tela do aluno e estorno com encerramento do plano).
// O Pix Automático ativo é cancelado no Asaas antes de gravar: se o Asaas
// recusar, nada muda aqui e a equipe pode tentar de novo.
export async function cancelRecurrenceBeforeDeactivation(subscription: DeactivationSubscription) {
  if (subscription?.asaasPixAuthorizationId && !["CANCELLED", "EXPIRED", "REFUSED"].includes(subscription.asaasPixAuthorizationStatus ?? "")) {
    await cancelAsaasAutomaticPixAuthorization(subscription.asaasPixAuthorizationId);
  }
}

// Suspende o acesso, revoga links abertos, encerra congelamentos e cancela a assinatura.
// O histórico e as cobranças já emitidas ficam como estão.
export async function applyStudentDeactivation(
  transaction: Prisma.TransactionClient,
  student: { id: string; subscription: DeactivationSubscription },
  actorName: string,
  now = new Date(),
) {
  await transaction.user.update({ where: { id: student.id }, data: { active: false, leftAt: now } });
  await transaction.session.deleteMany({ where: { userId: student.id } });
  await transaction.paymentLink.updateMany({ where: { userId: student.id, status: PaymentLinkStatus.OPEN }, data: { status: PaymentLinkStatus.REVOKED } });
  if (!student.subscription) return;
  await closeOpenPlanFreezes(transaction, student.subscription.id, actorName, now);
  await transaction.subscription.update({
    where: { id: student.subscription.id },
    data: {
      status: SubscriptionStatus.CANCELED,
      nextBillingAt: null,
      frozenAt: null,
      recurringEnabled: false,
      recurringMethod: null,
      automaticPixEnabled: false,
      asaasPixAuthorizationStatus: student.subscription.asaasPixAuthorizationId ? "CANCELLED" : student.subscription.asaasPixAuthorizationStatus,
    },
  });
}
