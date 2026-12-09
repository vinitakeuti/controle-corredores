import { PaymentStatus, Prisma, UserRole } from "@/generated/prisma/client";
import { AsaasError } from "@/lib/asaas";
import { formatCurrency } from "@/lib/format";
import { dateKeyInMaceio, formatDateKey, isDateKey } from "@/lib/maceio-date";
import { REFUND_REASON_MAX, refundedTotalCents } from "@/lib/payment-refund-rules";
import { prisma } from "@/lib/prisma";
import { applyStudentDeactivation, cancelRecurrenceBeforeDeactivation } from "@/lib/student-deactivation";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Pagamentos que entram no caixa do mês em que foram pagos. Com estorno
 * registrado, o pagamento segue contando no mês dele (mesmo que o gateway o
 * marque como estornado) e o estorno sai das entradas do mês em que aconteceu.
 * Um pagamento estornado pelo gateway sem registro continua fora, como antes.
 */
export const cashPaymentWhere: Prisma.PaymentWhereInput = {
  OR: [{ status: PaymentStatus.PAID }, { status: PaymentStatus.REFUNDED, refunds: { some: {} } }],
};

export class RefundError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "RefundError";
  }
}

/** Dia de Maceió (AAAA-MM-DD) gravado ao meio-dia local, como os lançamentos do financeiro. */
export function refundDateFromKey(key: string) {
  return new Date(`${key}T15:00:00.000Z`);
}

/** Com estorno registrado pela equipe, é o registro que vale: o gateway não muda mais a situação do pagamento. */
export async function hasRegisteredRefund(db: Db, paymentId: string) {
  return (await db.paymentRefund.count({ where: { paymentId } })) > 0;
}

/** Estornos de um mês, para o Financeiro e a Visão geral. */
export async function refundsBetween(from: Date, to: Date) {
  return prisma.paymentRefund.findMany({
    where: { refundedAt: { gte: from, lte: to } },
    select: {
      id: true, amountCents: true, refundedAt: true, reason: true, createdByName: true,
      payment: { select: { id: true, amountCents: true, installmentCount: true, method: true, paidAt: true, user: { select: { id: true, name: true } } } },
    },
    orderBy: [{ refundedAt: "desc" }, { createdAt: "desc" }],
  });
}

type RegisterInput = {
  studentId: string;
  paymentId: unknown;
  amountCents: unknown;
  refundedOn: unknown;
  reason: unknown;
  plan: unknown;
  actor: { id: string; name: string };
};

/**
 * Registra um estorno feito no Asaas ou na Appmax. Não chama o gateway para
 * estornar: o dinheiro já foi devolvido lá. Com plan = "end", o aluno é
 * inativado no mesmo passo (assinatura cancelada, acesso suspenso).
 */
export async function registerPaymentRefund(input: RegisterInput) {
  const paymentId = typeof input.paymentId === "string" ? input.paymentId.trim() : "";
  if (!paymentId) throw new RefundError("Escolha o pagamento estornado.");
  const student = await prisma.user.findUnique({
    where: { id: input.studentId },
    select: { id: true, role: true, active: true, subscription: { select: { id: true, status: true, asaasPixAuthorizationId: true, asaasPixAuthorizationStatus: true } } },
  });
  if (!student || student.role !== UserRole.STUDENT) throw new RefundError("Aluno não encontrado.", 404);
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { refunds: { select: { amountCents: true } } } });
  if (!payment || payment.userId !== student.id) throw new RefundError("Pagamento não encontrado.", 404);
  if ((payment.status !== PaymentStatus.PAID && payment.status !== PaymentStatus.REFUNDED) || !payment.paidAt) {
    throw new RefundError("Só dá para registrar estorno de um pagamento confirmado.", 409);
  }

  const amount = input.amountCents;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) throw new RefundError("Informe o valor estornado.");
  const remaining = payment.amountCents - refundedTotalCents(payment.refunds);
  if (remaining <= 0) throw new RefundError("Este pagamento já está todo estornado.", 409);
  if (amount > remaining) throw new RefundError(`O estorno passa do valor do pagamento. O máximo é ${formatCurrency(remaining)}.`);

  const todayKey = dateKeyInMaceio(new Date());
  const paidKey = dateKeyInMaceio(payment.paidAt);
  if (!isDateKey(input.refundedOn)) throw new RefundError("Informe a data do estorno.");
  const refundedOn = input.refundedOn;
  if (refundedOn > todayKey) throw new RefundError("A data do estorno não pode ser no futuro.");
  if (refundedOn < paidKey) throw new RefundError(`O estorno não pode ser antes do pagamento (${formatDateKey(paidKey)}).`);

  const reasonText = typeof input.reason === "string" ? input.reason.trim().replace(/\s+/g, " ") : "";
  if (reasonText.length > REFUND_REASON_MAX) throw new RefundError(`O motivo pode ter até ${REFUND_REASON_MAX} caracteres.`);

  // Encerrar ou manter o plano é obrigatório enquanto o aluno está ativo.
  let endPlan = false;
  if (student.active) {
    if (input.plan !== "end" && input.plan !== "keep") throw new RefundError("Diga se o plano será encerrado ou mantido.");
    endPlan = input.plan === "end";
  }

  if (endPlan) {
    try {
      await cancelRecurrenceBeforeDeactivation(student.subscription);
    } catch (error) {
      if (error instanceof AsaasError) throw new RefundError("Não foi possível cancelar o Pix Automático no Asaas. Nada foi registrado; tente de novo em instantes.", 502);
      throw error;
    }
  }

  const now = new Date();
  const refund = await prisma.$transaction(async (transaction) => {
    // Trava o pagamento: dois registros ao mesmo tempo não passam do valor pago.
    await transaction.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`;
    const recorded = await transaction.paymentRefund.aggregate({ where: { paymentId: payment.id }, _sum: { amountCents: true } });
    const available = payment.amountCents - (recorded._sum.amountCents ?? 0);
    if (amount > available) throw new RefundError(available > 0 ? `O estorno passa do valor do pagamento. O máximo é ${formatCurrency(available)}.` : "Este pagamento já está todo estornado.", 409);
    const created = await transaction.paymentRefund.create({
      data: { paymentId: payment.id, amountCents: amount, refundedAt: refundDateFromKey(refundedOn), reason: reasonText || null, source: "STAFF", createdById: input.actor.id, createdByName: input.actor.name },
    });
    if (endPlan) await applyStudentDeactivation(transaction, student, `${input.actor.name} (estorno)`, now);
    return created;
  });

  return { refund, remainingCents: remaining - amount, planEnded: endPlan };
}

/** Desfaz um registro feito por engano. Não reativa o aluno nem mexe no gateway. */
export async function deletePaymentRefund(input: { studentId: string; refundId: unknown }) {
  const refundId = typeof input.refundId === "string" ? input.refundId.trim() : "";
  if (!refundId) throw new RefundError("Estorno não encontrado.", 404);
  const refund = await prisma.paymentRefund.findUnique({ where: { id: refundId }, select: { id: true, payment: { select: { userId: true } } } });
  if (!refund || refund.payment.userId !== input.studentId) throw new RefundError("Estorno não encontrado.", 404);
  await prisma.paymentRefund.delete({ where: { id: refund.id } });
  return { deleted: true };
}
