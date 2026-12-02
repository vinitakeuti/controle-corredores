import { Prisma, ReminderType, SubscriptionStatus, UserRole } from "@prisma/client";
import type { EmailType } from "@/lib/email-log";
import { dueTomorrowMessage, getEmailConfiguration, paymentOverdueMessage, sendMessage, type Message } from "@/lib/email";
import { subscriptionChargeCents } from "@/lib/plan-billing";
import { prisma } from "@/lib/prisma";

/**
 * Lembretes de cobrança: "vence amanhã" e "mensalidade em atraso".
 *
 * Roda todo dia pelo agendador do próprio servidor (scripts/billing-reminder-scheduler.mjs),
 * pelo botão "Verificar agora" em Configurações > E-mails ou por um cron externo.
 * Cada aviso é registrado por aluno e vencimento, então rodar várias vezes não repete e-mails.
 */

export const BILLING_REMINDER_TASK = "billing-reminders";
export type ReminderTrigger = "AUTOMATIC" | "MANUAL" | "EXTERNAL";

const DAY_MS = 24 * 60 * 60 * 1000;
// Em atraso a partir do dia seguinte ao vencimento, a mesma regra do painel.
const OVERDUE_AFTER_DAYS = 1;
// Pix Automático e cartão recorrente podem levar alguns dias para confirmar o débito.
const OVERDUE_AFTER_DAYS_RECURRING = 3;
// Vencimentos mais antigos não recebem aviso automático: evita um disparo em massa na primeira execução.
const OVERDUE_WINDOW_DAYS = 10;
const MAX_ATTEMPTS = 3;
const CLAIM_TTL_MS = 15 * 60 * 1000;
const RUN_HISTORY_DAYS = 90;

function dateKeyInMaceio(date: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Maceio", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function shiftDateKey(key: string, days: number) {
  return new Date(Date.parse(`${key}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(fromKey: string, toKey: string) {
  return Math.round((Date.parse(`${toKey}T00:00:00.000Z`) - Date.parse(`${fromKey}T00:00:00.000Z`)) / DAY_MS);
}

// Maceió fica em UTC-03:00 o ano todo: o dia local começa às 03:00 UTC.
function startOfDateKey(key: string) {
  return new Date(`${key}T03:00:00.000Z`);
}

type Outcome = "sent" | "failed" | "skipped";

async function claimReminder(userId: string, type: ReminderType, dueKey: string) {
  const scheduledFor = new Date(`${dueKey}T12:00:00.000Z`);
  const where = { userId_type_scheduledFor: { userId, type, scheduledFor } };
  let reminder = await prisma.renewalReminder.findUnique({ where });
  if (!reminder) {
    try {
      reminder = await prisma.renewalReminder.create({ data: { userId, type, scheduledFor } });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      reminder = await prisma.renewalReminder.findUnique({ where });
    }
  }
  if (!reminder || reminder.sentAt || reminder.attempts >= MAX_ATTEMPTS) return null;
  // Só uma verificação por vez fica com o aviso; uma trava esquecida expira em 15 minutos.
  const claimed = await prisma.renewalReminder.updateMany({
    where: { id: reminder.id, sentAt: null, attempts: { lt: MAX_ATTEMPTS }, OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - CLAIM_TTL_MS) } }] },
    data: { claimedAt: new Date(), attempts: { increment: 1 } },
  });
  return claimed.count === 1 ? reminder.id : null;
}

async function deliverReminder({ userId, type, dueKey, recipient, message, logType }: { userId: string; type: ReminderType; dueKey: string; recipient: string; message: Message; logType: EmailType }): Promise<Outcome> {
  const reminderId = await claimReminder(userId, type, dueKey);
  if (!reminderId) return "skipped";
  try {
    await sendMessage(recipient, message, { type: logType });
    await prisma.renewalReminder.update({ where: { id: reminderId }, data: { sentAt: new Date(), claimedAt: null } });
    return "sent";
  } catch (error) {
    await prisma.renewalReminder.update({ where: { id: reminderId }, data: { claimedAt: null } }).catch(() => undefined);
    console.error("billing reminder failed", { type, userId, error });
    return "failed";
  }
}

export async function sendBillingReminders(now = new Date()) {
  const todayKey = dateKeyInMaceio(now);
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const oldestKey = shiftDateKey(todayKey, -OVERDUE_WINDOW_DAYS);
  const subscriptions = await prisma.subscription.findMany({
    where: {
      status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE] },
      isCourtesy: false,
      nextBillingAt: { gte: startOfDateKey(oldestKey), lt: startOfDateKey(shiftDateKey(tomorrowKey, 1)) },
      user: { is: { active: true, role: UserRole.STUDENT } },
    },
    select: { userId: true, status: true, planName: true, priceCents: true, billingPeriod: true, manualMonthlyBilling: true, recurringEnabled: true, nextBillingAt: true, user: { select: { name: true, email: true } } },
    orderBy: { nextBillingAt: "asc" },
  });

  const result = { checked: subscriptions.length, dueTomorrow: { sent: 0, failed: 0 }, overdue: { sent: 0, failed: 0 } };
  for (const subscription of subscriptions) {
    if (!subscription.nextBillingAt) continue;
    const dueKey = dateKeyInMaceio(subscription.nextBillingAt);
    const amountCents = subscriptionChargeCents(subscription.priceCents, subscription.billingPeriod, subscription.manualMonthlyBilling);
    if (dueKey === tomorrowKey && subscription.status === SubscriptionStatus.ACTIVE) {
      const outcome = await deliverReminder({ userId: subscription.userId, type: ReminderType.UPCOMING, dueKey, recipient: subscription.user.email, message: dueTomorrowMessage(subscription.user.name, amountCents, subscription.planName, subscription.nextBillingAt), logType: "DUE_TOMORROW" });
      if (outcome === "sent") result.dueTomorrow.sent += 1;
      if (outcome === "failed") result.dueTomorrow.failed += 1;
      continue;
    }
    const daysLate = daysBetween(dueKey, todayKey);
    const waitDays = subscription.recurringEnabled ? OVERDUE_AFTER_DAYS_RECURRING : OVERDUE_AFTER_DAYS;
    if (daysLate < waitDays || daysLate > OVERDUE_WINDOW_DAYS) continue;
    const outcome = await deliverReminder({ userId: subscription.userId, type: ReminderType.OVERDUE, dueKey, recipient: subscription.user.email, message: paymentOverdueMessage(subscription.user.name, amountCents, subscription.planName, subscription.nextBillingAt), logType: "PAYMENT_OVERDUE" });
    if (outcome === "sent") result.overdue.sent += 1;
    if (outcome === "failed") result.overdue.failed += 1;
  }
  return result;
}

export type BillingReminderResult = Awaited<ReturnType<typeof sendBillingReminders>>;

/** Executa a verificação e registra quando rodou, quem disparou e quantos e-mails saíram. */
export async function runBillingReminderTask(trigger: ReminderTrigger) {
  const run = await prisma.scheduledTaskRun.create({ data: { task: BILLING_REMINDER_TASK, trigger } });
  // Histórico curto: cada execução automática gera uma linha por hora no horário comercial.
  await prisma.scheduledTaskRun.deleteMany({ where: { task: BILLING_REMINDER_TASK, startedAt: { lt: new Date(Date.now() - RUN_HISTORY_DAYS * DAY_MS) } } }).catch(() => undefined);
  if (!getEmailConfiguration().configured) {
    const error = "SMTP não configurado: nenhum lembrete foi enviado.";
    await prisma.scheduledTaskRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), error } });
    return { ok: false as const, error };
  }
  try {
    const result = await sendBillingReminders();
    const sent = result.dueTomorrow.sent + result.overdue.sent;
    const failed = result.dueTomorrow.failed + result.overdue.failed;
    await prisma.scheduledTaskRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), checked: result.checked, sent, failed } });
    return { ok: true as const, ...result, sent, failed };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 240) : "Falha inesperada na verificação.";
    await prisma.scheduledTaskRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), error: message } }).catch(() => undefined);
    throw error;
  }
}

export async function getBillingReminderStatus() {
  const [lastRun, lastAutomatic] = await Promise.all([
    prisma.scheduledTaskRun.findFirst({ where: { task: BILLING_REMINDER_TASK }, orderBy: { startedAt: "desc" } }),
    prisma.scheduledTaskRun.findFirst({ where: { task: BILLING_REMINDER_TASK, trigger: "AUTOMATIC" }, orderBy: { startedAt: "desc" }, select: { startedAt: true } }),
  ]);
  return {
    lastRun: lastRun ? { trigger: lastRun.trigger as ReminderTrigger, startedAt: lastRun.startedAt.toISOString(), finished: Boolean(lastRun.finishedAt), checked: lastRun.checked, sent: lastRun.sent, failed: lastRun.failed, error: lastRun.error } : null,
    // As execuções automáticas acontecem de hora em hora das 09h às 20h; mais de 25 horas sem nenhuma indica que o agendador parou.
    automaticStale: Boolean(lastAutomatic && Date.now() - lastAutomatic.startedAt.getTime() > 25 * 60 * 60 * 1000),
    automaticNeverRan: !lastAutomatic,
  };
}

export type BillingReminderStatus = Awaited<ReturnType<typeof getBillingReminderStatus>>;
