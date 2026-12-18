import { SubscriptionStatus, UserRole } from "@/generated/prisma/enums";
import { LIABILITY_TERM_PDF_SHA256, LIABILITY_TERM_VERSION } from "@/lib/liability-term";
import { prisma } from "@/lib/prisma";
import { applyStudentDeactivation, cancelRecurrenceBeforeDeactivation } from "@/lib/student-deactivation";

/**
 * Ações sobre o aluno usadas pela tela da gestão e pelo conector do Claude, com as mesmas regras nos dois caminhos.
 * Quem chama confere a permissão antes (rotas da API e ferramentas do conector).
 */

export class StudentActionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/**
 * Inativa ou reativa o aluno. Inativar cancela antes a cobrança automática no gateway (se ele recusar, nada muda),
 * encerra o congelamento e as sessões. Reativar devolve o plano cancelado para "aguardando pagamento" (ou ativo, na cortesia).
 */
export async function setStudentActive(input: { studentId: string; active: boolean; actorName: string }) {
  const student = await prisma.user.findUnique({ where: { id: input.studentId }, include: { subscription: { include: { plan: true } } } });
  if (!student || student.role !== UserRole.STUDENT) throw new StudentActionError("Aluno não encontrado", 404);
  if (student.active === input.active) return { name: student.name, active: student.active, unchanged: true };

  if (!input.active) await cancelRecurrenceBeforeDeactivation(student.subscription);

  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    if (!input.active) {
      await applyStudentDeactivation(transaction, student, `${input.actorName} (inativação)`, now);
      return;
    }
    await transaction.user.update({ where: { id: student.id }, data: { active: true, leftAt: null } });
    await transaction.session.deleteMany({ where: { userId: student.id } });
    if (student.subscription?.status === SubscriptionStatus.CANCELED) {
      await transaction.subscription.update({
        where: { id: student.subscription.id },
        data: {
          status: student.subscription.isCourtesy ? SubscriptionStatus.ACTIVE : SubscriptionStatus.INCOMPLETE,
          nextBillingAt: null,
          recurringEnabled: false,
          recurringMethod: null,
          automaticPixEnabled: !student.subscription.isCourtesy && !student.subscription.manualMonthlyBilling && Boolean(student.subscription.plan?.automaticPixEnabled),
          asaasPixAuthorizationStatus: student.subscription.asaasPixAuthorizationId ? "CANCELLED" : student.subscription.asaasPixAuthorizationStatus,
        },
      });
    }
  });
  return { name: student.name, active: input.active, unchanged: false };
}

/** Valida o termo assinado que o aluno enviou: aprova, ou pede um novo envio explicando o motivo. */
export async function reviewLiabilityTerm(input: { studentId: string; action: "APPROVE" | "REJECT"; note: string; reviewerId: string }) {
  const note = input.note.trim().slice(0, 1000);
  if (input.action === "REJECT" && note.length < 3) throw new StudentActionError("Explique ao aluno o motivo do novo envio.");
  const student = await prisma.user.findFirst({ where: { id: input.studentId, role: UserRole.STUDENT }, select: { id: true, name: true, cpf: true, liabilityTermStatus: true, liabilityTermSignedPdf: true, liabilityTermSubmittedAt: true } });
  if (!student?.liabilityTermSignedPdf || student.liabilityTermStatus !== "SUBMITTED") throw new StudentActionError("Não há um termo pendente de validação.", 409);

  const reviewedAt = new Date();
  await prisma.user.update({
    where: { id: student.id },
    data: input.action === "APPROVE" ? {
      liabilityTermStatus: "APPROVED",
      liabilityTermAcceptedAt: student.liabilityTermSubmittedAt ?? reviewedAt,
      liabilityTermAcceptedName: student.name,
      liabilityTermAcceptedCpf: student.cpf,
      liabilityTermVersion: LIABILITY_TERM_VERSION,
      liabilityTermDocument: `Documento-base ${LIABILITY_TERM_VERSION}; SHA-256 ${LIABILITY_TERM_PDF_SHA256}. PDF assinado eletronicamente via GOV.BR e validado pela administração da Pace Lab.`,
      liabilityTermReviewedAt: reviewedAt,
      liabilityTermReviewedById: input.reviewerId,
      liabilityTermReviewNote: note || null,
    } : {
      liabilityTermStatus: "REJECTED",
      liabilityTermReviewedAt: reviewedAt,
      liabilityTermReviewedById: input.reviewerId,
      liabilityTermReviewNote: note,
    },
  });
  return { name: student.name, status: input.action === "APPROVE" ? "APPROVED" as const : "REJECTED" as const };
}
