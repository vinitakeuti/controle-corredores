import { PaymentLinkStatus, PaymentMethod, Prisma, SubscriptionStatus, UserRole, type Subscription } from "@/generated/prisma/client";
import { cancelAppmaxSubscription } from "@/lib/appmax";
import { cancelAsaasAutomaticPixAuthorization } from "@/lib/asaas";
import { addDays, dateKeyInMaceio, daysBetween, formatDateKey, isDateKey, startOfDateKey } from "@/lib/maceio-date";
import { prisma } from "@/lib/prisma";

/**
 * Congelamento do plano.
 *
 * Ao começar, o vencimento sai da assinatura (nada é cobrado, lembrado ou contado como atraso)
 * e fica guardado no registro do congelamento. Na volta, ele avança o mesmo número de dias
 * que o plano ficou parado: os dias que faltavam no início voltam a contar a partir do retorno.
 * A assinatura continua ativa, então o aluno mantém o acesso à área dele.
 *
 * Cobranças automáticas feitas pelo próprio gateway (Pix Automático no Asaas e recorrência da
 * Appmax no cartão ou Pix) são canceladas ao congelar e de novo no início, caso o aluno tenha
 * ativado outra enquanto o congelamento estava agendado.
 */

export const FREEZE_MAX_PAST_DAYS = 60;
export const FREEZE_MAX_FUTURE_DAYS = 90;
export const FREEZE_MAX_LENGTH_DAYS = 365;
const AUTOMATIC_RETURN = "Volta automática";
const TERMINAL_PIX_STATUSES = ["CANCELLED", "EXPIRED", "REFUSED"];

export class PlanFreezeError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type Tx = Prisma.TransactionClient;
type FreezeSubscription = Pick<Subscription, "status" | "planId" | "isCourtesy" | "nextBillingAt" | "frozenAt">;
type RecurrenceSubscription = Pick<Subscription, "id" | "asaasPixAuthorizationId" | "asaasPixAuthorizationStatus" | "providerSubscriptionId" | "recurringEnabled" | "recurringMethod">;

const openFreeze = { endedOn: null, canceledAt: null } satisfies Prisma.PlanFreezeWhereInput;

async function lockSubscription(tx: Tx, subscriptionId: string) {
  await tx.$queryRaw`SELECT id FROM "Subscription" WHERE id = ${subscriptionId} FOR UPDATE`;
}

export function pixAutomaticWillBeCanceled(subscription: Pick<Subscription, "asaasPixAuthorizationId" | "asaasPixAuthorizationStatus">) {
  return Boolean(subscription.asaasPixAuthorizationId && !TERMINAL_PIX_STATUSES.includes(subscription.asaasPixAuthorizationStatus ?? ""));
}

/**
 * Recorrência da Appmax que a própria Appmax cobraria no vencimento: "CARD" (cartão) ou "PIX".
 * Quando há Pix Automático do Asaas ativo, a recorrência ligada é a dele.
 */
export function appmaxRecurrenceToCancel(subscription: Omit<RecurrenceSubscription, "id">): "CARD" | "PIX" | null {
  if (!subscription.providerSubscriptionId || !subscription.recurringEnabled || pixAutomaticWillBeCanceled(subscription)) return null;
  return subscription.recurringMethod === PaymentMethod.PIX ? "PIX" : "CARD";
}

/** Nome da cobrança automática cancelada, a partir do registro guardado no congelamento. */
export function canceledRecurrenceLabel(entry: string) {
  if (entry.startsWith("asaas-pix:")) return "Pix Automático";
  if (entry.startsWith("appmax-pix:")) return "Pix recorrente na Appmax";
  return "cartão de crédito na Appmax";
}

/**
 * Cancela no gateway a cobrança automática da assinatura, se houver. Se o gateway recusar,
 * lança o erro antes de qualquer gravação. Devolve o registro para o congelamento e os campos
 * da assinatura a atualizar.
 */
async function cancelRecurringCharges(subscription: RecurrenceSubscription) {
  if (pixAutomaticWillBeCanceled(subscription)) {
    try {
      await cancelAsaasAutomaticPixAuthorization(subscription.asaasPixAuthorizationId!);
    } catch (error) {
      console.error("plan freeze: automatic pix cancellation failed", { subscriptionId: subscription.id, error });
      throw new PlanFreezeError("Não foi possível cancelar o Pix Automático no Asaas. Nada foi alterado; tente de novo em instantes.", 502);
    }
    return {
      entry: `asaas-pix:${subscription.asaasPixAuthorizationId}`,
      data: { asaasPixAuthorizationStatus: "CANCELLED", recurringEnabled: false, recurringMethod: null } satisfies Prisma.SubscriptionUpdateInput,
    };
  }
  const appmax = appmaxRecurrenceToCancel(subscription);
  if (appmax) {
    try {
      await cancelAppmaxSubscription(subscription.providerSubscriptionId!, "Plano congelado");
    } catch (error) {
      console.error("plan freeze: appmax subscription cancellation failed", { subscriptionId: subscription.id, error });
      throw new PlanFreezeError(`Não foi possível cancelar a cobrança automática ${appmax === "CARD" ? "no cartão" : "via Pix"} na Appmax. Nada foi alterado; tente de novo em instantes.`, 502);
    }
    // O id da Appmax continua gravado para reconhecer os avisos que ainda chegarem sobre ela;
    // o registro no congelamento impede que eles religuem a recorrência ou cancelem o plano.
    return {
      entry: `appmax-${appmax === "CARD" ? "card" : "pix"}:${subscription.providerSubscriptionId}`,
      data: { recurringEnabled: false, recurringMethod: null } satisfies Prisma.SubscriptionUpdateInput,
    };
  }
  return null;
}

/** Diz se a assinatura recorrente da Appmax foi cancelada por um congelamento deste plano. */
export async function appmaxSubscriptionCanceledByFreeze(subscriptionId: string, providerSubscriptionId: string | null | undefined) {
  if (!providerSubscriptionId) return false;
  const freeze = await prisma.planFreeze.findFirst({
    where: { subscriptionId, canceledRecurrences: { hasSome: [`appmax-card:${providerSubscriptionId}`, `appmax-pix:${providerSubscriptionId}`] } },
    select: { id: true },
  });
  return Boolean(freeze);
}

/** Motivo que impede congelar, ou null quando o plano pode ser congelado. */
export function freezeBlocker(active: boolean, subscription: FreezeSubscription | null) {
  if (!active) return "O aluno está inativo.";
  if (!subscription || !subscription.planId) return "O aluno ainda não tem um plano.";
  if (subscription.frozenAt) return "O plano já está congelado.";
  if (subscription.isCourtesy) return "Cortesias não têm vencimento, então não há dias para congelar.";
  if (subscription.status === SubscriptionStatus.INCOMPLETE) return "O aluno ainda não pagou o primeiro período do plano.";
  if (subscription.status === SubscriptionStatus.PAST_DUE) return "A assinatura está em atraso. Regularize o pagamento antes de congelar.";
  if (subscription.status !== SubscriptionStatus.ACTIVE || !subscription.nextBillingAt) return "O plano ainda não tem um vencimento definido.";
  return null;
}

/** Dias do plano que ainda restam a partir do início do congelamento. */
export function remainingDaysFrom(startKey: string, paidUntil: Date) {
  return daysBetween(startKey, dateKeyInMaceio(paidUntil));
}

function cleanReason(value: unknown) {
  if (typeof value !== "string") return null;
  const reason = value.trim().replace(/\s+/g, " ");
  return reason ? reason.slice(0, 200) : null;
}

function validateExpectedEnd(startKey: string, expectedEndKey: string | null) {
  if (expectedEndKey === null) return;
  if (!isDateKey(expectedEndKey)) throw new PlanFreezeError("Informe uma data de volta válida.");
  if (daysBetween(startKey, expectedEndKey) < 1) throw new PlanFreezeError("A volta precisa ser depois do início do congelamento.");
  if (daysBetween(startKey, expectedEndKey) > FREEZE_MAX_LENGTH_DAYS) throw new PlanFreezeError("O congelamento pode durar no máximo 1 ano.");
}

async function studentWithSubscription(studentId: string) {
  const student = await prisma.user.findUnique({ where: { id: studentId }, include: { subscription: true } });
  if (!student || student.role !== UserRole.STUDENT) throw new PlanFreezeError("Aluno não encontrado.", 404);
  return student;
}

async function resumeInTransaction(tx: Tx, freeze: { id: string; subscriptionId: string; startsOn: Date; pausedBillingAt: Date | null }, returnKey: string, actorName: string) {
  if (!freeze.pausedBillingAt) throw new PlanFreezeError("O vencimento guardado deste congelamento não foi encontrado.", 409);
  const frozenDays = daysBetween(dateKeyInMaceio(freeze.startsOn), returnKey);
  const resumedBillingAt = addDays(freeze.pausedBillingAt, frozenDays);
  await tx.planFreeze.update({ where: { id: freeze.id }, data: { endedOn: startOfDateKey(returnKey), resumedBillingAt, endedByName: actorName } });
  await tx.subscription.update({ where: { id: freeze.subscriptionId }, data: { frozenAt: null, nextBillingAt: resumedBillingAt } });
  return resumedBillingAt;
}

/**
 * Leva um congelamento ao estado do dia: começa quando a data de início chega e volta sozinho
 * na previsão de volta. Seguro para rodar várias vezes.
 */
export async function processPlanFreeze(freezeId: string, now = new Date()) {
  const today = dateKeyInMaceio(now);
  // No dia do início, cancela a cobrança automática que o aluno possa ter ativado enquanto o
  // congelamento estava agendado. Se o gateway falhar, o início fica para a próxima verificação.
  const pending = await prisma.planFreeze.findUnique({ where: { id: freezeId }, include: { subscription: { include: { user: { select: { active: true } } } } } });
  if (pending && !pending.appliedAt && !pending.endedOn && !pending.canceledAt && dateKeyInMaceio(pending.startsOn) <= today) {
    const subscription = pending.subscription;
    const stillFreezable = !freezeBlocker(subscription.user.active, subscription) && remainingDaysFrom(dateKeyInMaceio(pending.startsOn), subscription.nextBillingAt!) >= 1;
    const recurrence = stillFreezable ? await cancelRecurringCharges(subscription) : null;
    if (recurrence) {
      await prisma.$transaction([
        prisma.subscription.update({ where: { id: subscription.id }, data: recurrence.data }),
        prisma.planFreeze.update({ where: { id: pending.id }, data: { canceledRecurrences: { push: recurrence.entry } } }),
      ]);
    }
  }
  return prisma.$transaction(async (tx) => {
    const found = await tx.planFreeze.findUnique({ where: { id: freezeId }, select: { subscriptionId: true } });
    if (!found) return "missing" as const;
    await lockSubscription(tx, found.subscriptionId);
    let freeze = await tx.planFreeze.findUniqueOrThrow({ where: { id: freezeId } });
    if (freeze.endedOn || freeze.canceledAt) return "closed" as const;
    const startKey = dateKeyInMaceio(freeze.startsOn);

    if (!freeze.appliedAt) {
      if (startKey > today) return "scheduled" as const;
      const subscription = await tx.subscription.findUnique({ where: { id: freeze.subscriptionId }, include: { user: { select: { active: true } } } });
      // O plano mudou depois do agendamento (cortesia, atraso, inativação): não há mais o que congelar.
      if (!subscription || freezeBlocker(subscription.user.active, subscription) || remainingDaysFrom(startKey, subscription.nextBillingAt!) < 1) {
        await tx.planFreeze.update({ where: { id: freeze.id }, data: { canceledAt: now, endedByName: "Cancelado: o plano mudou antes do início" } });
        return "canceled" as const;
      }
      freeze = await tx.planFreeze.update({ where: { id: freeze.id }, data: { appliedAt: now, pausedBillingAt: subscription.nextBillingAt } });
      await tx.subscription.update({ where: { id: subscription.id }, data: { frozenAt: freeze.startsOn, nextBillingAt: null } });
    }

    if (freeze.expectedEndOn && dateKeyInMaceio(freeze.expectedEndOn) <= today) {
      await resumeInTransaction(tx, freeze, dateKeyInMaceio(freeze.expectedEndOn), AUTOMATIC_RETURN);
      return "ended" as const;
    }
    return "active" as const;
  });
}

/** Começa os congelamentos agendados para hoje e devolve os que chegaram na previsão de volta. */
export async function processDuePlanFreezes(now = new Date()) {
  const endOfToday = startOfDateKey(dateKeyInMaceio(addDays(now, 1)));
  const due = await prisma.planFreeze.findMany({
    where: { ...openFreeze, OR: [{ appliedAt: null, startsOn: { lt: endOfToday } }, { appliedAt: { not: null }, expectedEndOn: { lt: endOfToday } }] },
    select: { id: true },
  });
  const result = { started: 0, ended: 0, canceled: 0, failed: 0 };
  for (const { id } of due) {
    const before = await prisma.planFreeze.findUnique({ where: { id }, select: { appliedAt: true } });
    try {
      const outcome = await processPlanFreeze(id, now);
      if (outcome === "canceled") result.canceled += 1;
      if ((outcome === "active" || outcome === "ended") && !before?.appliedAt) result.started += 1;
      if (outcome === "ended") result.ended += 1;
    } catch (error) {
      result.failed += 1;
      console.error("plan freeze processing failed", { freezeId: id, error });
    }
  }
  return result;
}

export async function createPlanFreeze(input: { studentId: string; startKey: unknown; expectedEndKey: unknown; reason: unknown; actorName: string }) {
  const today = dateKeyInMaceio(new Date());
  if (!isDateKey(input.startKey)) throw new PlanFreezeError("Informe a data de início do congelamento.");
  const startKey = input.startKey;
  if (daysBetween(startKey, today) > FREEZE_MAX_PAST_DAYS) throw new PlanFreezeError(`O início pode ser no máximo ${FREEZE_MAX_PAST_DAYS} dias atrás.`);
  if (daysBetween(today, startKey) > FREEZE_MAX_FUTURE_DAYS) throw new PlanFreezeError(`O início pode ser agendado para no máximo ${FREEZE_MAX_FUTURE_DAYS} dias à frente.`);
  const expectedEndKey = input.expectedEndKey === null || input.expectedEndKey === undefined || input.expectedEndKey === "" ? null : String(input.expectedEndKey);
  validateExpectedEnd(startKey, expectedEndKey);

  const student = await studentWithSubscription(input.studentId);
  const subscription = student.subscription;
  const blocker = freezeBlocker(student.active, subscription);
  if (blocker || !subscription?.nextBillingAt) throw new PlanFreezeError(blocker ?? "O plano ainda não tem um vencimento definido.", 409);
  const dueKey = dateKeyInMaceio(subscription.nextBillingAt);
  if (daysBetween(startKey, dueKey) < 1) {
    throw new PlanFreezeError(`O plano está pago até ${formatDateKey(dueKey)}. A partir de ${formatDateKey(startKey)} não sobram dias para congelar.`, 409);
  }
  if (await prisma.planFreeze.findFirst({ where: { subscriptionId: subscription.id, ...openFreeze }, select: { id: true } })) {
    throw new PlanFreezeError("Já existe um congelamento agendado para este aluno.", 409);
  }

  // O gateway continuaria cobrando no vencimento (Pix Automático ou cartão recorrente).
  // Cancela antes de gravar: se o gateway recusar, nada muda.
  const recurrence = await cancelRecurringCharges(subscription);

  const freeze = await prisma.$transaction(async (tx) => {
    await lockSubscription(tx, subscription.id);
    if (await tx.planFreeze.findFirst({ where: { subscriptionId: subscription.id, ...openFreeze }, select: { id: true } })) {
      throw new PlanFreezeError("Já existe um congelamento agendado para este aluno.", 409);
    }
    const created = await tx.planFreeze.create({
      data: { subscriptionId: subscription.id, userId: student.id, startsOn: startOfDateKey(startKey), expectedEndOn: expectedEndKey ? startOfDateKey(expectedEndKey) : null, reason: cleanReason(input.reason), canceledRecurrences: recurrence ? [recurrence.entry] : [], createdByName: input.actorName },
    });
    // Links de pagamento abertos deixariam o aluno pagar um plano parado.
    await tx.paymentLink.updateMany({ where: { userId: student.id, status: PaymentLinkStatus.OPEN }, data: { status: PaymentLinkStatus.REVOKED } });
    if (recurrence) await tx.subscription.update({ where: { id: subscription.id }, data: recurrence.data });
    return created;
  });
  const state = await processPlanFreeze(freeze.id);
  return { state, canceledRecurrence: recurrence ? canceledRecurrenceLabel(recurrence.entry) : null, remainingDays: daysBetween(startKey, dueKey) };
}

async function findOpenFreeze(studentId: string) {
  const student = await studentWithSubscription(studentId);
  if (!student.subscription) throw new PlanFreezeError("O aluno ainda não tem um plano.", 409);
  const freeze = await prisma.planFreeze.findFirst({ where: { subscriptionId: student.subscription.id, ...openFreeze } });
  return { student, freeze };
}

export async function resumePlanFreeze(input: { studentId: string; returnKey: unknown; actorName: string }) {
  const today = dateKeyInMaceio(new Date());
  if (!isDateKey(input.returnKey)) throw new PlanFreezeError("Informe o dia da volta.");
  const returnKey = input.returnKey;
  const { freeze } = await findOpenFreeze(input.studentId);
  if (!freeze || !freeze.appliedAt) throw new PlanFreezeError("O plano deste aluno não está congelado.", 409);
  const startKey = dateKeyInMaceio(freeze.startsOn);
  if (returnKey < startKey) throw new PlanFreezeError(`A volta não pode ser antes do início do congelamento (${formatDateKey(startKey)}).`);
  if (returnKey > today) throw new PlanFreezeError("A volta não pode ser no futuro. Para isso, altere a previsão de volta.");
  return prisma.$transaction(async (tx) => {
    await lockSubscription(tx, freeze.subscriptionId);
    const current = await tx.planFreeze.findUniqueOrThrow({ where: { id: freeze.id } });
    if (current.endedOn || current.canceledAt) throw new PlanFreezeError("Este congelamento já foi encerrado. Atualize a página.", 409);
    return resumeInTransaction(tx, current, returnKey, input.actorName);
  });
}

export async function updateExpectedReturn(input: { studentId: string; expectedEndKey: unknown }) {
  const { freeze } = await findOpenFreeze(input.studentId);
  if (!freeze) throw new PlanFreezeError("Não há congelamento em andamento para este aluno.", 409);
  const expectedEndKey = input.expectedEndKey === null || input.expectedEndKey === "" ? null : String(input.expectedEndKey);
  validateExpectedEnd(dateKeyInMaceio(freeze.startsOn), expectedEndKey);
  if (expectedEndKey && freeze.appliedAt && expectedEndKey <= dateKeyInMaceio(new Date())) {
    throw new PlanFreezeError("Para encerrar hoje ou numa data que já passou, use Descongelar.");
  }
  await prisma.planFreeze.update({ where: { id: freeze.id }, data: { expectedEndOn: expectedEndKey ? startOfDateKey(expectedEndKey) : null } });
}

export async function cancelScheduledPlanFreeze(input: { studentId: string; actorName: string }) {
  const { freeze } = await findOpenFreeze(input.studentId);
  if (!freeze) throw new PlanFreezeError("Não há congelamento agendado para este aluno.", 409);
  if (freeze.appliedAt) throw new PlanFreezeError("O congelamento já começou. Use Descongelar para encerrá-lo.", 409);
  const canceled = await prisma.planFreeze.updateMany({ where: { id: freeze.id, appliedAt: null, ...openFreeze }, data: { canceledAt: new Date(), endedByName: input.actorName } });
  if (!canceled.count) throw new PlanFreezeError("O congelamento mudou de situação. Atualize a página.", 409);
}

/** Inativação do aluno: encerra o congelamento em andamento e cancela o agendado. */
export async function closeOpenPlanFreezes(tx: Tx, subscriptionId: string, actorName: string, now = new Date()) {
  const today = startOfDateKey(dateKeyInMaceio(now));
  await tx.planFreeze.updateMany({ where: { subscriptionId, ...openFreeze, appliedAt: { not: null } }, data: { endedOn: today, endedByName: actorName } });
  await tx.planFreeze.updateMany({ where: { subscriptionId, ...openFreeze, appliedAt: null }, data: { canceledAt: now, endedByName: actorName } });
}

export type PlanFreezeEntry = {
  id: string;
  state: "scheduled" | "active" | "ended" | "canceled";
  startKey: string;
  expectedEndKey: string | null;
  endKey: string | null;
  remainingDays: number | null;
  frozenDays: number | null;
  paidUntilKey: string | null;
  resumedBillingKey: string | null;
  reason: string | null;
  canceledRecurrences: string[];
  createdByName: string;
  endedByName: string | null;
  createdAt: string;
};

/** Situação do congelamento para o perfil do aluno: o atual (agendado ou em andamento) e o histórico. */
export async function getPlanFreezeOverview(subscription: Pick<Subscription, "id" | "nextBillingAt"> | null) {
  if (!subscription) return { current: null, history: [] as PlanFreezeEntry[] };
  const today = dateKeyInMaceio(new Date());
  const freezes = await prisma.planFreeze.findMany({ where: { subscriptionId: subscription.id }, orderBy: { createdAt: "desc" }, take: 12 });
  const entries = freezes.map((freeze): PlanFreezeEntry => {
    const startKey = dateKeyInMaceio(freeze.startsOn);
    const state = freeze.canceledAt ? "canceled" : freeze.endedOn ? "ended" : freeze.appliedAt ? "active" : "scheduled";
    const paidUntil = state === "scheduled" ? subscription.nextBillingAt : freeze.pausedBillingAt;
    const endKey = freeze.endedOn ? dateKeyInMaceio(freeze.endedOn) : null;
    return {
      id: freeze.id,
      state,
      startKey,
      expectedEndKey: freeze.expectedEndOn ? dateKeyInMaceio(freeze.expectedEndOn) : null,
      endKey,
      remainingDays: paidUntil ? Math.max(0, remainingDaysFrom(startKey, paidUntil)) : null,
      frozenDays: state === "active" ? Math.max(0, daysBetween(startKey, today)) : endKey ? daysBetween(startKey, endKey) : null,
      paidUntilKey: paidUntil ? dateKeyInMaceio(paidUntil) : null,
      resumedBillingKey: freeze.resumedBillingAt ? dateKeyInMaceio(freeze.resumedBillingAt) : null,
      reason: freeze.reason,
      canceledRecurrences: freeze.canceledRecurrences.map(canceledRecurrenceLabel),
      createdByName: freeze.createdByName,
      endedByName: freeze.endedByName,
      createdAt: freeze.createdAt.toISOString(),
    };
  });
  const current = entries.find((entry) => entry.state === "scheduled" || entry.state === "active") ?? null;
  return { current, history: entries.filter((entry) => entry !== current) };
}

export type PlanFreezeOverview = Awaited<ReturnType<typeof getPlanFreezeOverview>>;
