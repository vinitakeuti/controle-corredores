import { AiAudience, AiChannel, InfluencerPayoutStatus, PaymentMethod, PaymentStatus, Prisma, SubscriptionStatus, UserRole, WorkAreaType } from "@/generated/prisma/client";
import { canAccessFeature, canFreezePlan, managerFeatures, type ManagerFeature } from "@/lib/access-control";
import { findTool, maskCpf, paymentSituation, type ToolContext } from "@/lib/ai/tools";
import { demandAssignmentMessage, sendMessage } from "@/lib/email";
import { financeMonthRange, loadFinanceMonth } from "@/lib/finance-month";
import { formatCurrency, formatPhone, maceioDateParts, maceioDayEnd, maceioDayStart, maceioInputDate, paymentLabel, paymentMethodLabel } from "@/lib/format";
import { currentMonthKey, influencerTypeLabel, monthName, parseMonthKey, totalsByInfluencer, totalsOf } from "@/lib/influencers";
import { daysBetween, dateKeyInMaceio } from "@/lib/maceio-date";
import { cancelScheduledPlanFreeze, createPlanFreeze, PlanFreezeError, resumePlanFreeze, updateExpectedReturn } from "@/lib/plan-freeze";
import { findStaffPlan, paymentLinkTermsForPlan, planDisplayName } from "@/lib/plans";
import { managementAppUrl, portalUrl } from "@/lib/portal";
import { prisma } from "@/lib/prisma";
import { reviewLiabilityTerm, setStudentActive, StudentActionError } from "@/lib/student-admin-actions";
import { createOpaqueToken, hashOpaqueToken } from "@/lib/tokens";
import { canUseWhatsAppInbox, listWhatsAppConversations, loadWhatsAppView, sendHumanReply } from "@/lib/whatsapp/inbox";
import { getWhatsAppRecord } from "@/lib/whatsapp/settings";
import { formatWhatsapp } from "@/lib/whatsapp/phone";
import type { McpUser } from "@/lib/mcp/oauth";

/**
 * Ferramentas do conector do Claude. Cada uma diz quem pode usá-la, com as mesmas regras das telas e rotas da gestão;
 * a lista que o Claude recebe já vem filtrada pela conta de quem conectou. As que alteram dados executam na hora
 * (o Claude pede a confirmação da pessoa) e entram no histórico de ações da IA.
 */

type Args = Record<string, unknown>;
export type McpToolContext = { user: McpUser; conversationId: () => Promise<string> };
export type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  allowed: (user: McpUser) => boolean;
  mutates: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  /** Resultado em JSON. "erro" marca falha; nas que alteram dados, "resumo" vai para o histórico. */
  run: (args: Args, context: McpToolContext) => Promise<Record<string, unknown>>;
};

/** Erro com mensagem para a pessoa (vai como resposta da ferramenta). */
export class ToolError extends Error {}

const STAFF_ROLES = [UserRole.ADMIN, UserRole.MANAGER, UserRole.OPERATOR];
const DAY_MS = 86_400_000;
const can = (feature: ManagerFeature) => (user: McpUser) => canAccessFeature(user, feature);
const isAdmin = (user: McpUser) => user.role === UserRole.ADMIN;
const canReviewTerms = (user: McpUser) => user.role === UserRole.ADMIN || user.role === UserRole.OPERATOR;

const text = (value: unknown, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const normalize = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const dateOnly = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Maceio", day: "2-digit", month: "2-digit", year: "numeric" });
const dateTime = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Maceio", weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const longDate = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Maceio", weekday: "long", day: "numeric", month: "long", year: "numeric" });
const day = (date: Date | null | undefined) => (date ? dateOnly.format(date) : null);
const when = (date: Date | null | undefined) => (date ? dateTime.format(date) : null);
const profileUrl = (id: string) => `${managementAppUrl()}/admin/alunos/${id}`;
const todayKey = () => maceioInputDate(new Date());

function integer(value: unknown, min: number, max: number, fallback: number) {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

/** "AAAA-MM-DD" no fuso de Maceió; recusa datas que não existem (31/02). */
function parseDay(value: unknown) {
  const match = typeof value === "string" ? value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!match) return null;
  const [year, month, dayOfMonth] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== dayOfMonth) return null;
  return { key: match[0], start: maceioDayStart(year, month, dayOfMonth), end: maceioDayEnd(year, month, dayOfMonth) };
}

/** "AAAA-MM-DDTHH:mm" no fuso de Maceió (UTC−3, sem horário de verão). */
function parseLocalDateTime(value: unknown) {
  const match = typeof value === "string" ? value.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/) : null;
  if (!match || !parseDay(`${match[1]}-${match[2]}-${match[3]}`) || Number(match[4]) > 23 || Number(match[5]) > 59) return null;
  return new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00-03:00`);
}

/** Período de/até (AAAA-MM-DD). Sem datas, usa o padrão; com só uma, a outra fica aberta até hoje ou desde o início. */
function parseRange(args: Args, fallbackDays: number | null) {
  const from = args.de === undefined || args.de === "" ? null : parseDay(args.de);
  const to = args.ate === undefined || args.ate === "" ? null : parseDay(args.ate);
  if ((args.de && !from) || (args.ate && !to)) throw new ToolError("Data inválida. Use AAAA-MM-DD.");
  if (from && to && to.end < from.start) throw new ToolError("A data final vem antes da inicial.");
  if (!from && !to) {
    if (fallbackDays === null) return null;
    const { year, month, day: today } = maceioDateParts();
    return { gte: maceioDayStart(year, month, today - fallbackDays + 1), lte: maceioDayEnd(year, month, today) };
  }
  return { ...(from ? { gte: from.start } : {}), ...(to ? { lte: to.end } : {}) };
}

function rangeLabel(range: { gte?: Date; lte?: Date } | null) {
  if (!range) return "sem limite de data";
  return `${range.gte ? day(range.gte) : "o início"} a ${range.lte ? day(range.lte) : "hoje"}`;
}

async function findStudent(id: unknown) {
  const studentId = text(id, 60);
  const student = studentId ? await prisma.user.findFirst({ where: { id: studentId, role: UserRole.STUDENT }, select: { id: true, name: true, active: true } }) : null;
  if (!student) throw new ToolError("Aluno não encontrado. Use buscar_alunos para achar o id.");
  return student;
}

// ---------- demandas ----------

async function myBoards(userId: string) {
  const memberships = await prisma.workAreaMember.findMany({ where: { userId }, include: { workArea: { include: { columns: { orderBy: { position: "asc" }, select: { id: true, name: true } } } } }, orderBy: { workArea: { name: "asc" } } });
  return memberships.map((item) => item.workArea);
}
type Board = Awaited<ReturnType<typeof myBoards>>[number];

function pickBoard(boards: Board[], wanted: string) {
  if (!boards.length) throw new ToolError("Você não participa de nenhum quadro de demandas.");
  const options = `Quadros: ${boards.map((board) => board.name).join(", ")}.`;
  if (!wanted) {
    const board = boards.find((item) => item.type === WorkAreaType.GENERAL) ?? (boards.length === 1 ? boards[0] : null);
    if (!board) throw new ToolError(`Em qual quadro? ${options}`);
    return board;
  }
  const byId = boards.find((board) => board.id === wanted);
  if (byId) return byId;
  const target = normalize(wanted);
  const exact = boards.filter((board) => normalize(board.name) === target);
  const partial = exact.length ? exact : boards.filter((board) => normalize(board.name).includes(target));
  if (partial.length === 1) return partial[0];
  throw new ToolError(partial.length ? `"${wanted}" combina com mais de um quadro. ${options}` : `Quadro "${wanted}" não encontrado entre os seus. ${options}`);
}

function pickColumn(board: Board, wanted: string) {
  if (!board.columns.length) throw new ToolError(`O quadro ${board.name} não tem colunas.`);
  if (!wanted) return board.columns[0];
  const target = normalize(wanted);
  const column = board.columns.find((item) => item.id === wanted) ?? board.columns.find((item) => normalize(item.name) === target) ?? board.columns.find((item) => normalize(item.name).includes(target));
  if (!column) throw new ToolError(`Coluna "${wanted}" não existe no quadro ${board.name}. Colunas: ${board.columns.map((item) => item.name).join(", ")}.`);
  return column;
}

/** Responsáveis por id ou nome, entre a equipe ativa (as mesmas pessoas que a tela de demandas aceita). */
async function resolveAssignees(values: unknown) {
  if (values !== undefined && values !== null && !Array.isArray(values)) throw new ToolError("responsaveis precisa ser uma lista de nomes ou ids, ex.: [\"Maria\"]. Lista vazia tira todos.");
  const wanted = Array.isArray(values) ? [...new Set(values.map((item) => text(item, 120)).filter(Boolean))].slice(0, 30) : [];
  const team = await prisma.user.findMany({ where: { active: true, role: { in: STAFF_ROLES } }, select: { id: true, name: true, email: true } });
  return wanted.map((value) => matchPerson(team, value, "na equipe ativa"));
}

/** Acha uma pessoa por id ou pelo nome (completo, um dos nomes ou parte dele); pede o nome completo se houver mais de uma. */
function matchPerson<T extends { id: string; name: string }>(people: T[], value: string, where: string) {
  const byId = people.find((person) => person.id === value);
  if (byId) return byId;
  const target = normalize(value);
  const exact = people.filter((person) => normalize(person.name) === target);
  const matches = exact.length ? exact : people.filter((person) => normalize(person.name).split(/\s+/).some((part) => part === target) || normalize(person.name).includes(target));
  if (matches.length === 1) return matches[0];
  throw new ToolError(matches.length ? `"${value}" pode ser: ${matches.map((person) => person.name).join(", ")}. Use o nome completo.` : `Não achei "${value}" ${where}.`);
}

async function memberDemand(id: unknown, userId: string) {
  const demandId = text(id, 60);
  const demand = demandId ? await prisma.demand.findUnique({ where: { id: demandId }, include: { workArea: { include: { columns: { orderBy: { position: "asc" }, select: { id: true, name: true } } } }, assignees: true } }) : null;
  if (!demand) throw new ToolError("Demanda não encontrada. Use listar_demandas para achar o id.");
  const membership = await prisma.workAreaMember.findUnique({ where: { workAreaId_userId: { workAreaId: demand.workAreaId, userId } }, select: { id: true } });
  if (!membership) throw new ToolError("Você não faz parte do quadro desta demanda.");
  return demand;
}

/** Avisa por e-mail quem passou a ser responsável, como a tela de demandas faz (menos a própria pessoa que pediu). */
function notifyAssignees(people: { id: string; name: string; email: string }[], actorId: string, demand: { title: string; scheduledAt: Date | null }, board: { id: string; name: string }) {
  return Promise.all(people.filter((person) => person.id !== actorId).map((person) => sendMessage(person.email, demandAssignmentMessage({ recipientName: person.name, title: demand.title, workAreaName: board.name, scheduledAt: demand.scheduledAt, demandUrl: `${managementAppUrl()}/admin/demandas/${board.id}` }), { type: "DEMAND_ASSIGNMENT" }).catch(() => undefined)));
}

const demandInclude = { workArea: { select: { name: true } }, column: { select: { name: true } }, assignees: { include: { user: { select: { name: true } } } } } as const;
type DemandRow = Prisma.DemandGetPayload<{ include: typeof demandInclude }>;
const demandView = (demand: DemandRow, descriptionLimit = 500) => ({
  id: demand.id, titulo: demand.title, quadro: demand.workArea.name, coluna: demand.column.name, quando: when(demand.scheduledAt),
  responsaveis: demand.assignees.map((item) => item.user.name), concluida: Boolean(demand.completedAt),
  ...(demand.description ? { descricao: demand.description.slice(0, descriptionLimit) } : {}),
});

// ---------- ferramentas do assistente interno, reaproveitadas ----------

function staffContext(user: McpUser, conversationId = ""): ToolContext {
  return { audience: AiAudience.STAFF, channel: AiChannel.CLAUDE, isGroup: false, leadPrices: false, actor: { id: user.id, name: user.name, role: user.role, managerPermissions: user.managerPermissions }, conversationId };
}

/** Mesma ferramenta do assistente da gestão. As de escrita preparam e executam na hora (no app, a pessoa confirma num botão). */
function fromAssistant(name: string, title: string, description?: string): McpTool {
  const tool = findTool(name);
  if (!tool) throw new Error(`Ferramenta do assistente não encontrada: ${name}`);
  return {
    name, title,
    description: description ?? tool.description,
    inputSchema: tool.parameters,
    allowed: (user) => tool.allowed(staffContext(user)),
    mutates: tool.mutating,
    destructive: tool.mutating && Boolean(tool.irreversible),
    async run(args, context) {
      if (!tool.mutating) return (await tool.run(args, staffContext(context.user))) as Record<string, unknown>;
      const toolContext = staffContext(context.user, await context.conversationId());
      const prepared = await tool.prepare(args, toolContext);
      if (!prepared.ok) return { erro: prepared.error };
      const executed = await tool.execute(prepared.input as Args, toolContext);
      return { resumo: prepared.summary, mensagem: executed.message, ...(executed.result as Record<string, unknown>), ...(executed.display ? { mostrarUmaVez: executed.display } : {}) };
    },
  };
}

// ---------- painel do dia ----------

async function studentsSection(user: McpUser) {
  const now = new Date();
  const { year, month, day: today } = maceioDateParts(now);
  const todayStart = maceioDayStart(year, month, today);
  const inThreeDays = maceioDayEnd(year, month, today + 3);
  const inSevenDays = maceioDayEnd(year, month, today + 7);
  const activeStudent = { role: UserRole.STUDENT, active: true };
  const overdueWhere: Prisma.UserWhereInput = { ...activeStudent, subscription: { is: { OR: [{ status: SubscriptionStatus.PAST_DUE }, { nextBillingAt: { lt: now } }] } } };
  const awaitingWhere: Prisma.UserWhereInput = { ...activeStudent, subscription: { is: { status: SubscriptionStatus.INCOMPLETE } } };
  const openFreeze = { endedOn: null, canceledAt: null };
  const [overdueCount, overdue, dueSoon, awaitingCount, awaiting, failed, paid, returning, starting, terms, newCount] = await Promise.all([
    prisma.user.count({ where: overdueWhere }),
    prisma.user.findMany({ where: overdueWhere, select: { id: true, name: true, phone: true, subscription: { select: { planName: true, priceCents: true, nextBillingAt: true } } }, orderBy: { subscription: { nextBillingAt: "desc" } }, take: 15 }),
    prisma.subscription.findMany({ where: { status: SubscriptionStatus.ACTIVE, isCourtesy: false, frozenAt: null, nextBillingAt: { gte: now, lte: inThreeDays }, user: { is: activeStudent } }, select: { nextBillingAt: true, planName: true, priceCents: true, recurringEnabled: true, user: { select: { id: true, name: true } } }, orderBy: { nextBillingAt: "asc" }, take: 20 }),
    prisma.user.count({ where: awaitingWhere }),
    prisma.user.findMany({ where: awaitingWhere, select: { id: true, name: true, createdAt: true, subscription: { select: { planName: true } } }, orderBy: { createdAt: "desc" }, take: 10 }),
    prisma.payment.findMany({ where: { status: PaymentStatus.FAILED, updatedAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } }, select: { id: true, amountCents: true, method: true, updatedAt: true, lastError: true, user: { select: { id: true, name: true } } }, orderBy: { updatedAt: "desc" }, take: 10 }),
    prisma.payment.findMany({ where: { status: PaymentStatus.PAID, paidAt: { gte: maceioDayStart(year, month, today - 1) } }, select: { id: true, amountCents: true, method: true, paidAt: true, user: { select: { id: true, name: true } } }, orderBy: { paidAt: "desc" }, take: 20 }),
    prisma.planFreeze.findMany({ where: { ...openFreeze, appliedAt: { not: null }, expectedEndOn: { lte: inSevenDays } }, select: { expectedEndOn: true, user: { select: { id: true, name: true } } }, orderBy: { expectedEndOn: "asc" }, take: 10 }),
    prisma.planFreeze.findMany({ where: { ...openFreeze, appliedAt: null, startsOn: { lte: inSevenDays } }, select: { startsOn: true, user: { select: { id: true, name: true } } }, orderBy: { startsOn: "asc" }, take: 10 }),
    canReviewTerms(user) ? prisma.user.findMany({ where: { role: UserRole.STUDENT, liabilityTermStatus: "SUBMITTED" }, select: { id: true, name: true, liabilityTermSubmittedAt: true }, orderBy: { liabilityTermSubmittedAt: "asc" }, take: 10 }) : Promise.resolve(null),
    prisma.user.count({ where: { role: UserRole.STUDENT, createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } } }),
  ]);
  const todayKeyValue = dateKeyInMaceio(now);
  return {
    mensalidadesEmAtraso: {
      total: overdueCount,
      maisRecentes: overdue.map((student) => ({ id: student.id, nome: student.name, telefone: formatPhone(student.phone), plano: student.subscription?.planName ?? null, valor: student.subscription ? formatCurrency(student.subscription.priceCents) : null, venceuEm: day(student.subscription?.nextBillingAt), diasEmAtraso: student.subscription?.nextBillingAt ? Math.max(0, daysBetween(dateKeyInMaceio(student.subscription.nextBillingAt), todayKeyValue)) : null })),
    },
    vencemNosProximos3Dias: dueSoon.map((item) => ({ id: item.user.id, nome: item.user.name, vence: day(item.nextBillingAt), plano: item.planName, valor: formatCurrency(item.priceCents), cobrancaAutomatica: item.recurringEnabled })),
    aguardandoPrimeiroPagamento: { total: awaitingCount, maisRecentes: awaiting.map((student) => ({ id: student.id, nome: student.name, cadastradoEm: day(student.createdAt), plano: student.subscription?.planName ?? null })) },
    pagamentosRecusadosEm7Dias: failed.map((payment) => ({ pagamentoId: payment.id, alunoId: payment.user.id, nome: payment.user.name, valor: formatCurrency(payment.amountCents), metodo: paymentMethodLabel(payment.method), em: when(payment.updatedAt), motivo: payment.lastError?.slice(0, 160) ?? null })),
    pagamentosConfirmadosOntemEHoje: paid.map((payment) => ({ alunoId: payment.user.id, nome: payment.user.name, valor: formatCurrency(payment.amountCents), metodo: paymentMethodLabel(payment.method), pagoEm: when(payment.paidAt) })),
    congelamentos: {
      voltamEm7Dias: returning.map((item) => ({ id: item.user.id, nome: item.user.name, previsaoDeVolta: day(item.expectedEndOn), previsaoJaPassou: Boolean(item.expectedEndOn && item.expectedEndOn < todayStart) })),
      comecamEm7Dias: starting.map((item) => ({ id: item.user.id, nome: item.user.name, inicio: day(item.startsOn) })),
    },
    ...(terms ? { termosParaValidar: terms.map((student) => ({ id: student.id, nome: student.name, enviadoEm: day(student.liabilityTermSubmittedAt) })) } : {}),
    novosCadastrosEm7Dias: newCount,
  };
}

async function demandsSection(user: McpUser) {
  const boards = await prisma.workAreaMember.findMany({ where: { userId: user.id }, select: { workAreaId: true } });
  if (!boards.length) return { observacao: "Você não participa de nenhum quadro de demandas." };
  const { year, month, day: today } = maceioDateParts();
  const todayStart = maceioDayStart(year, month, today);
  const base = { workAreaId: { in: boards.map((item) => item.workAreaId) }, archivedAt: null };
  const mineOverdue: Prisma.DemandWhereInput = { ...base, completedAt: null, scheduledAt: { lt: todayStart }, assignees: { some: { userId: user.id } } };
  const [agenda, overdueCount, overdue, undatedCount] = await Promise.all([
    prisma.demand.findMany({ where: { ...base, scheduledAt: { gte: todayStart, lte: maceioDayEnd(year, month, today) } }, include: demandInclude, orderBy: { scheduledAt: "asc" }, take: 20 }),
    prisma.demand.count({ where: mineOverdue }),
    prisma.demand.findMany({ where: mineOverdue, include: demandInclude, orderBy: { scheduledAt: "desc" }, take: 15 }),
    prisma.demand.count({ where: { ...base, completedAt: null, scheduledAt: null, assignees: { some: { userId: user.id } } } }),
  ]);
  return {
    agendaDeHoje: agenda.map((demand) => demandView(demand, 200)),
    minhasAtrasadas: { total: overdueCount, maisRecentes: overdue.map((demand) => demandView(demand, 200)) },
    minhasSemData: undatedCount,
  };
}

async function whatsappSection() {
  const where = { channel: AiChannel.WHATSAPP, archivedAt: null, needsHuman: true };
  const [total, rows] = await Promise.all([
    prisma.aiConversation.count({ where }),
    prisma.aiConversation.findMany({ where, select: { id: true, title: true, contactName: true, contactPhone: true, needsHumanReason: true, lastMessageAt: true }, orderBy: { lastMessageAt: "desc" }, take: 10 }),
  ]);
  return { pedemAtendimento: total, conversas: rows.map((row) => ({ id: row.id, contato: row.title ?? row.contactName, telefone: row.contactPhone ? formatWhatsapp(row.contactPhone) : null, motivo: row.needsHumanReason, ultimaMensagemEm: when(row.lastMessageAt) })) };
}

async function financeSection() {
  const range = financeMonthRange();
  const month = await loadFinanceMonth(range);
  return { mes: range.label, entradasRecebidas: formatCurrency(month.cashRevenue), saidas: formatCurrency(month.costs), resultadoProjetado: formatCurrency(month.projectedResult), detalhes: "Use resumo_financeiro para a composição." };
}

async function salesSection() {
  const { year, month, day: today } = maceioDateParts();
  const monthWhere = { role: UserRole.STUDENT, createdAt: { gte: maceioDayStart(year, month, 1) } };
  const [monthNew, monthApproved, todayNew] = await Promise.all([
    prisma.user.count({ where: monthWhere }),
    prisma.user.count({ where: { ...monthWhere, payments: { some: { status: PaymentStatus.PAID } } } }),
    prisma.user.count({ where: { role: UserRole.STUDENT, createdAt: { gte: maceioDayStart(year, month, today) } } }),
  ]);
  return { cadastrosHoje: todayNew, cadastrosNoMes: monthNew, comPagamentoAprovadoNoMes: monthApproved };
}

async function marketingSection() {
  const pending = await prisma.influencerPayout.aggregate({ where: { status: InfluencerPayoutStatus.APPROVED }, _count: { _all: true }, _sum: { amountCents: true } });
  return { repassesAprovadosAPagar: pending._count._all, valorAPagar: formatCurrency(pending._sum.amountCents ?? 0) };
}

async function safely(load: () => Promise<unknown>) {
  try { return await load(); }
  catch (error) {
    console.error("mcp painel_do_dia section failed", error);
    return { erro: "Não foi possível carregar esta parte agora." };
  }
}

// ---------- lista ----------

const featureLabels: Record<ManagerFeature, string> = { overview: "Visão geral", demands: "Demandas e agenda", sales: "Vendas", students: "Alunos e cobranças", analysis: "Analisar dados", finance: "Financeiro", plans: "Planos", marketing: "Experts & Creators", integrations: "Integrações", assistant: "Assistente e WhatsApp" };
const roleLabels: Record<string, string> = { ADMIN: "Administrador", MANAGER: "Gerente", OPERATOR: "Operador" };
const studentListFilters = ["em_atraso", "aguardando_pagamento", "vencendo", "congelados", "cortesias", "novos", "termo_para_validar", "ativos", "inativos"] as const;
const paymentFilters = ["pagos", "pendentes", "vencidos", "recusados", "expirados", "estornados", "todos"] as const;
const demandFilters = ["abertas", "minhas", "atrasadas", "hoje", "sem_data", "concluidas", "todas"] as const;
const methodByArg: Record<string, PaymentMethod> = { pix: PaymentMethod.PIX, cartao: PaymentMethod.CARD, boleto: PaymentMethod.BOLETO };
const PAGE = 25;
const userMessage = (error: unknown) => error instanceof ToolError || error instanceof PlanFreezeError || error instanceof StudentActionError ? error.message : null;

const tools: McpTool[] = [
  {
    name: "minha_conta",
    title: "Minha conta e permissões",
    description: "Quem está conectado: nome, papel na equipe, áreas da gestão liberadas, permissões especiais e quadros de demandas de que participa. Use para saber o que pode ser feito com esta conta.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    allowed: () => true,
    mutates: false,
    async run(_args, { user }) {
      const boards = await prisma.workAreaMember.findMany({ where: { userId: user.id }, select: { workArea: { select: { name: true } } }, orderBy: { workArea: { name: "asc" } } });
      return {
        nome: user.name, email: user.email, papel: roleLabels[user.role] ?? user.role,
        areasLiberadas: managerFeatures.filter((feature) => canAccessFeature(user, feature)).map((feature) => featureLabels[feature]),
        permissoes: { congelarPlanos: canFreezePlan(user), validarTermos: canReviewTerms(user), inativarAlunos: isAdmin(user) && canAccessFeature(user, "students"), lancamentosFinanceiros: isAdmin(user), whatsapp: canUseWhatsAppInbox(user) },
        quadrosDeDemandas: boards.map((item) => item.workArea.name),
        gestao: managementAppUrl(),
      };
    },
  },
  {
    name: "painel_do_dia",
    title: "Painel do dia",
    description: "O que pede atenção hoje, só nas áreas liberadas para esta conta: mensalidades em atraso e vencendo, primeiros pagamentos pendentes, pagamentos recusados e confirmados, congelamentos que começam ou terminam, termos para validar, agenda e demandas atrasadas, conversas do WhatsApp esperando a equipe, números do mês (vendas e financeiro) e repasses a pagar. Comece o acompanhamento por aqui.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    allowed: () => true,
    mutates: false,
    async run(_args, { user }) {
      const sections: [string, () => Promise<unknown>][] = [];
      if (canAccessFeature(user, "students")) sections.push(["alunosECobrancas", () => studentsSection(user)]);
      if (canAccessFeature(user, "demands")) sections.push(["demandas", () => demandsSection(user)]);
      if (canUseWhatsAppInbox(user)) sections.push(["whatsapp", whatsappSection]);
      if (canAccessFeature(user, "sales")) sections.push(["vendas", salesSection]);
      if (canAccessFeature(user, "finance")) sections.push(["financeiro", financeSection]);
      if (canAccessFeature(user, "marketing")) sections.push(["creators", marketingSection]);
      const loaded = await Promise.all(sections.map(([, load]) => safely(load)));
      return { hoje: longDate.format(new Date()), conta: user.name, ...Object.fromEntries(sections.map(([key], index) => [key, loaded[index]])) };
    },
  },
  fromAssistant("buscar_alunos", "Buscar alunos"),
  fromAssistant("ver_aluno", "Ver aluno"),
  {
    name: "listar_alunos",
    title: "Listar alunos por situação",
    description: "Lista alunos por situação, 25 por página: em_atraso (mensalidade vencida, mesma regra das telas), aguardando_pagamento (primeiro pagamento), vencendo (vence nos próximos N dias), congelados, cortesias, novos (cadastrados nos últimos N dias), termo_para_validar, ativos ou inativos.",
    inputSchema: { type: "object", properties: { filtro: { type: "string", enum: [...studentListFilters] }, dias: { type: "integer", minimum: 1, maximum: 90, description: "Para vencendo e novos. Padrão: 7." }, pagina: { type: "integer", minimum: 1 } }, required: ["filtro"], additionalProperties: false },
    allowed: can("students"),
    mutates: false,
    async run(args) {
      const filter = studentListFilters.find((item) => item === args.filtro);
      if (!filter) return { erro: `Filtro inválido. Use: ${studentListFilters.join(", ")}.` };
      const days = integer(args.dias, 1, 90, 7);
      const now = new Date();
      const { year, month, day: today } = maceioDateParts(now);
      const activeStudent = { role: UserRole.STUDENT, active: true };
      const where: Prisma.UserWhereInput =
        filter === "em_atraso" ? { ...activeStudent, subscription: { is: { OR: [{ status: SubscriptionStatus.PAST_DUE }, { nextBillingAt: { lt: now } }] } } }
        : filter === "aguardando_pagamento" ? { ...activeStudent, subscription: { is: { status: SubscriptionStatus.INCOMPLETE } } }
        : filter === "vencendo" ? { ...activeStudent, subscription: { is: { status: SubscriptionStatus.ACTIVE, isCourtesy: false, frozenAt: null, nextBillingAt: { gte: now, lte: maceioDayEnd(year, month, today + days) } } } }
        : filter === "congelados" ? { ...activeStudent, subscription: { is: { frozenAt: { not: null } } } }
        : filter === "cortesias" ? { ...activeStudent, subscription: { is: { isCourtesy: true } } }
        : filter === "novos" ? { role: UserRole.STUDENT, createdAt: { gte: maceioDayStart(year, month, today - days + 1) } }
        : filter === "termo_para_validar" ? { role: UserRole.STUDENT, liabilityTermStatus: "SUBMITTED" }
        : filter === "inativos" ? { role: UserRole.STUDENT, active: false }
        : activeStudent;
      const orderBy: Prisma.UserOrderByWithRelationInput = filter === "vencendo" ? { subscription: { nextBillingAt: "asc" } } : filter === "em_atraso" ? { subscription: { nextBillingAt: "desc" } } : filter === "novos" ? { createdAt: "desc" } : filter === "inativos" ? { leftAt: "desc" } : { name: "asc" };
      const total = await prisma.user.count({ where });
      const pages = Math.max(1, Math.ceil(total / PAGE));
      const page = Math.min(integer(args.pagina, 1, 10_000, 1), pages);
      const students = await prisma.user.findMany({ where, orderBy, skip: (page - 1) * PAGE, take: PAGE, select: { id: true, name: true, email: true, phone: true, active: true, createdAt: true, leftAt: true, liabilityTermSubmittedAt: true, subscription: { select: { status: true, planName: true, priceCents: true, nextBillingAt: true, isCourtesy: true, frozenAt: true, recurringEnabled: true } } } });
      return {
        filtro: filter, total, pagina: page, paginas: pages,
        alunos: students.map((student) => ({
          id: student.id, nome: student.name, email: student.email, telefone: formatPhone(student.phone), conta: student.active ? "ativa" : "inativa",
          ...(filter === "novos" ? { cadastradoEm: day(student.createdAt) } : {}), ...(filter === "inativos" ? { saiuEm: day(student.leftAt) } : {}), ...(filter === "termo_para_validar" ? { termoEnviadoEm: day(student.liabilityTermSubmittedAt) } : {}),
          assinatura: student.subscription ? { situacao: student.subscription.frozenAt ? "Congelada" : paymentSituation(student.subscription), plano: student.subscription.planName, valor: formatCurrency(student.subscription.priceCents), proximaCobranca: day(student.subscription.nextBillingAt), cobrancaAutomatica: student.subscription.recurringEnabled, cortesia: student.subscription.isCourtesy } : null,
        })),
      };
    },
  },
  fromAssistant("resumo_alunos", "Resumo dos alunos"),
  fromAssistant("listar_planos", "Planos"),
  {
    name: "listar_pagamentos",
    title: "Listar pagamentos",
    description: "Pagamentos dos alunos, 25 por página: pagos (padrão: últimos 7 dias, pela data do pagamento), pendentes (ainda no prazo), vencidos (pendentes com vencimento passado), recusados, expirados, estornados ou todos. Filtra por período (de/ate), método e aluno. Para mensalidades em atraso, use listar_alunos com em_atraso.",
    inputSchema: { type: "object", properties: { situacao: { type: "string", enum: [...paymentFilters] }, de: { type: "string", description: "AAAA-MM-DD" }, ate: { type: "string", description: "AAAA-MM-DD" }, metodo: { type: "string", enum: ["pix", "cartao", "boleto"] }, aluno_id: { type: "string" }, pagina: { type: "integer", minimum: 1 } }, additionalProperties: false },
    allowed: (user) => canAccessFeature(user, "students") || canAccessFeature(user, "finance"),
    mutates: false,
    async run(args, { user }) {
      const filter = args.situacao === undefined ? "pagos" : paymentFilters.find((item) => item === args.situacao);
      if (!filter) return { erro: `Situação inválida. Use: ${paymentFilters.join(", ")}.` };
      const studentId = text(args.aluno_id, 60);
      const method = args.metodo === undefined ? null : methodByArg[String(args.metodo)];
      if (method === undefined) return { erro: "Método inválido. Use pix, cartao ou boleto." };
      const defaults: Record<typeof filter, number | null> = { pagos: 7, pendentes: null, vencidos: null, recusados: 30, expirados: 30, estornados: 90, todos: 30 };
      const range = parseRange(args, studentId ? null : defaults[filter]);
      const now = new Date();
      const dated = (field: "paidAt" | "dueAt" | "updatedAt" | "createdAt") => (range ? { [field]: range } : {});
      const where: Prisma.PaymentWhereInput = {
        ...(studentId ? { userId: studentId } : {}), ...(method ? { method } : {}),
        ...(filter === "pagos" ? { status: PaymentStatus.PAID, ...dated("paidAt") }
          : filter === "pendentes" ? { status: PaymentStatus.PENDING, AND: [{ dueAt: { gte: now } }, dated("dueAt")] }
          : filter === "vencidos" ? { status: PaymentStatus.PENDING, AND: [{ dueAt: { lt: now } }, dated("dueAt")] }
          : filter === "recusados" ? { status: PaymentStatus.FAILED, ...dated("updatedAt") }
          : filter === "expirados" ? { status: PaymentStatus.EXPIRED, ...dated("updatedAt") }
          : filter === "estornados" ? { OR: [{ status: PaymentStatus.REFUNDED, ...dated("updatedAt") }, { refunds: { some: range ? { refundedAt: range } : {} } }] }
          : dated("createdAt")),
      };
      const orderBy: Prisma.PaymentOrderByWithRelationInput = filter === "pagos" ? { paidAt: "desc" } : filter === "pendentes" ? { dueAt: "asc" } : filter === "vencidos" ? { dueAt: "desc" } : filter === "todos" ? { createdAt: "desc" } : { updatedAt: "desc" };
      // Soma de valores é número de receita: só para quem vê o financeiro (a tela de Vendas também esconde de quem não é administrador).
      const showTotal = canAccessFeature(user, "finance") || isAdmin(user);
      const [total, sum] = await Promise.all([prisma.payment.count({ where }), showTotal ? prisma.payment.aggregate({ where, _sum: { amountCents: true } }) : Promise.resolve(null)]);
      const pages = Math.max(1, Math.ceil(total / PAGE));
      const page = Math.min(integer(args.pagina, 1, 10_000, 1), pages);
      const payments = await prisma.payment.findMany({ where, orderBy, skip: (page - 1) * PAGE, take: PAGE, select: { id: true, amountCents: true, installmentCount: true, status: true, method: true, dueAt: true, paidAt: true, lastError: true, provider: true, user: { select: { id: true, name: true } }, refunds: { select: { amountCents: true, refundedAt: true } } } });
      return {
        situacao: filter, periodo: rangeLabel(range), total, pagina: page, paginas: pages,
        ...(sum ? { soma: formatCurrency(sum._sum.amountCents ?? 0) } : {}),
        pagamentos: payments.map((payment) => {
          const refunded = payment.refunds.reduce((total, refund) => total + refund.amountCents, 0);
          return {
            id: payment.id, aluno: { id: payment.user.id, nome: payment.user.name }, valor: formatCurrency(payment.amountCents), ...(payment.installmentCount > 1 ? { parcelas: payment.installmentCount } : {}),
            situacao: paymentLabel(payment.status), metodo: paymentMethodLabel(payment.method), gateway: payment.provider, vencimento: day(payment.dueAt), pagoEm: when(payment.paidAt),
            ...(refunded ? { estornado: formatCurrency(refunded), estornadoEm: day(payment.refunds[payment.refunds.length - 1]?.refundedAt) } : {}),
            ...(payment.status === PaymentStatus.FAILED && payment.lastError ? { motivo: payment.lastError.slice(0, 160) } : {}),
          };
        }),
      };
    },
  },
  {
    name: "resumo_vendas",
    title: "Resumo de vendas",
    description: "Cadastros de alunos num período (padrão: mês atual), como a tela Vendas: total, com pagamento aprovado e pendentes, por vendedor, e os mais recentes. O valor vendido só aparece para administradores. Traz também a lista de vendedores (id) para definir_vendedor.",
    inputSchema: { type: "object", properties: { de: { type: "string", description: "AAAA-MM-DD" }, ate: { type: "string", description: "AAAA-MM-DD" }, situacao: { type: "string", enum: ["todas", "aprovadas", "pendentes"] } }, additionalProperties: false },
    allowed: can("sales"),
    mutates: false,
    async run(args, { user }) {
      const { year, month, day: today } = maceioDateParts();
      const range = parseRange(args, null) ?? { gte: maceioDayStart(year, month, 1), lte: maceioDayEnd(year, month, today) };
      const status = args.situacao === "aprovadas" || args.situacao === "pendentes" ? args.situacao : "todas";
      const where: Prisma.UserWhereInput = { role: UserRole.STUDENT, createdAt: range, ...(status === "aprovadas" ? { payments: { some: { status: PaymentStatus.PAID } } } : status === "pendentes" ? { payments: { none: { status: PaymentStatus.PAID } } } : {}) };
      const [rows, sellers] = await Promise.all([
        prisma.user.findMany({ where, orderBy: { createdAt: "desc" }, select: { id: true, name: true, createdAt: true, saleOwner: { select: { name: true } }, subscription: { select: { planName: true } }, payments: { where: { status: PaymentStatus.PAID }, orderBy: { paidAt: "asc" }, take: 1, select: { amountCents: true } } } }),
        prisma.user.findMany({ where: { active: true, role: { in: [UserRole.ADMIN, UserRole.OPERATOR] } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      ]);
      const showRevenue = isAdmin(user);
      const bySeller = new Map<string, { cadastros: number; aprovados: number }>();
      for (const row of rows) {
        const key = row.saleOwner?.name ?? "Sem vendedor";
        const entry = bySeller.get(key) ?? { cadastros: 0, aprovados: 0 };
        entry.cadastros += 1;
        if (row.payments.length) entry.aprovados += 1;
        bySeller.set(key, entry);
      }
      const approved = rows.filter((row) => row.payments.length > 0).length;
      return {
        periodo: rangeLabel(range), situacao: status, cadastros: rows.length, comPagamentoAprovado: approved, semPagamento: rows.length - approved,
        ...(showRevenue ? { valorDosPrimeirosPagamentos: formatCurrency(rows.reduce((sum, row) => sum + (row.payments[0]?.amountCents ?? 0), 0)) } : {}),
        porVendedor: [...bySeller.entries()].sort((a, b) => b[1].cadastros - a[1].cadastros).map(([vendedor, totals]) => ({ vendedor, ...totals })),
        maisRecentes: rows.slice(0, 30).map((row) => ({ id: row.id, nome: row.name, cadastradoEm: day(row.createdAt), vendedor: row.saleOwner?.name ?? null, plano: row.subscription?.planName ?? null, pagamento: row.payments.length ? "aprovado" : "pendente", ...(showRevenue && row.payments[0] ? { valor: formatCurrency(row.payments[0].amountCents) } : {}) })),
        vendedores: sellers.map((seller) => ({ id: seller.id, nome: seller.name })),
      };
    },
  },
  {
    name: "listar_quadros",
    title: "Quadros de demandas",
    description: "Quadros de demandas de que a pessoa participa, com as colunas (na ordem), os membros e quantas demandas abertas cada um tem. Use antes de criar ou mover demandas.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    allowed: can("demands"),
    mutates: false,
    async run(_args, { user }) {
      const boards = await prisma.workArea.findMany({ where: { members: { some: { userId: user.id } } }, orderBy: { name: "asc" }, include: { columns: { orderBy: { position: "asc" }, select: { id: true, name: true } }, members: { select: { user: { select: { id: true, name: true } } } }, _count: { select: { demands: { where: { completedAt: null, archivedAt: null } } } } } });
      if (!boards.length) return { quadros: [], observacao: "Você não participa de nenhum quadro de demandas." };
      return { quadros: boards.map((board) => ({ id: board.id, nome: board.name, tipo: board.type === WorkAreaType.GENERAL ? "geral" : "setor", colunas: board.columns.map((column) => ({ id: column.id, nome: column.name })), membros: board.members.map((member) => ({ id: member.user.id, nome: member.user.name })), abertas: board._count.demands })) };
    },
  },
  {
    name: "listar_demandas",
    title: "Listar demandas",
    description: "Demandas dos quadros de que a pessoa participa: abertas (padrão), minhas (abertas com a pessoa como responsável), atrasadas (minhas, com data antes de hoje), hoje, sem_data (minhas), concluidas ou todas. Filtra por quadro (nome ou id) e por texto no título. Arquivadas ficam de fora.",
    inputSchema: { type: "object", properties: { filtro: { type: "string", enum: [...demandFilters] }, quadro: { type: "string" }, busca: { type: "string" }, limite: { type: "integer", minimum: 1, maximum: 60 } }, additionalProperties: false },
    allowed: can("demands"),
    mutates: false,
    async run(args, { user }) {
      const filter = args.filtro === undefined ? "abertas" : demandFilters.find((item) => item === args.filtro);
      if (!filter) return { erro: `Filtro inválido. Use: ${demandFilters.join(", ")}.` };
      const boards = await myBoards(user.id);
      if (!boards.length) return { demandas: [], observacao: "Você não participa de nenhum quadro de demandas." };
      const wanted = text(args.quadro, 80);
      const boardIds = wanted ? [pickBoard(boards, wanted).id] : boards.map((board) => board.id);
      const { year, month, day: today } = maceioDateParts();
      const todayStart = maceioDayStart(year, month, today);
      const mine = { assignees: { some: { userId: user.id } } };
      const search = text(args.busca, 80);
      const where: Prisma.DemandWhereInput = {
        workAreaId: { in: boardIds }, archivedAt: null, ...(search ? { title: { contains: search, mode: "insensitive" } } : {}),
        ...(filter === "abertas" ? { completedAt: null }
          : filter === "minhas" ? { completedAt: null, ...mine }
          : filter === "atrasadas" ? { completedAt: null, scheduledAt: { lt: todayStart }, ...mine }
          : filter === "hoje" ? { scheduledAt: { gte: todayStart, lte: maceioDayEnd(year, month, today) } }
          : filter === "sem_data" ? { completedAt: null, scheduledAt: null, ...mine }
          : filter === "concluidas" ? { completedAt: { not: null } }
          : {}),
      };
      const limit = integer(args.limite, 1, 60, 30);
      const orderBy: Prisma.DemandOrderByWithRelationInput[] = filter === "concluidas" ? [{ completedAt: "desc" }] : filter === "atrasadas" ? [{ scheduledAt: "desc" }] : [{ scheduledAt: { sort: "asc", nulls: "last" } }, { position: "asc" }];
      const [total, demands] = await Promise.all([prisma.demand.count({ where }), prisma.demand.findMany({ where, include: demandInclude, orderBy, take: limit })]);
      return { filtro: filter, total, mostrando: demands.length, demandas: demands.map((demand) => demandView(demand)) };
    },
  },
  fromAssistant("listar_agenda", "Agenda"),
  {
    name: "listar_conversas_whatsapp",
    title: "Conversas do WhatsApp",
    description: "Conversas do WhatsApp da Pace Lab (alunos, leads e equipe). Por padrão, só as que pedem atendimento humano; com filtro todas, as mais recentes. Busca por nome ou telefone. Use ver_conversa_whatsapp para ler.",
    inputSchema: { type: "object", properties: { filtro: { type: "string", enum: ["atendimento", "todas"] }, busca: { type: "string" }, cursor: { type: "string", description: "proximaPagina da resposta anterior." } }, additionalProperties: false },
    allowed: canUseWhatsAppInbox,
    mutates: false,
    async run(args) {
      const page = await listWhatsAppConversations({ query: text(args.busca, 80), cursor: text(args.cursor, 60) || null, onlyNeedsHuman: args.filtro !== "todas" });
      const audiences: Record<string, string> = { LEAD: "lead", STUDENT: "aluno", STAFF: "equipe" };
      return {
        pedemAtendimento: page.needsHumanCount,
        conversas: page.items.map((item) => ({ id: item.id, contato: item.title, telefone: item.contactPhone ? formatWhatsapp(item.contactPhone) : null, tipo: item.isGroup ? "grupo" : audiences[item.audience] ?? item.audience, precisaDeAtendimento: item.needsHuman, iaPausadaAte: item.pausedUntil ? when(new Date(item.pausedUntil)) : null, ultimaMensagemEm: when(new Date(item.lastMessageAt)), previa: item.preview })),
        proximaPagina: page.nextCursor,
      };
    },
  },
  {
    name: "ver_conversa_whatsapp",
    title: "Ler conversa do WhatsApp",
    description: "Lê as últimas mensagens de uma conversa do WhatsApp (padrão: 30), com quem escreveu cada uma: o contato, a IA ou alguém da equipe. Mostra se a conversa pede atendimento e o motivo.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, ultimas: { type: "integer", minimum: 1, maximum: 100 } }, required: ["id"], additionalProperties: false },
    allowed: canUseWhatsAppInbox,
    mutates: false,
    async run(args) {
      const view = await loadWhatsAppView(text(args.id, 60));
      if (!view) return { erro: "Conversa não encontrada. Use listar_conversas_whatsapp para achar o id." };
      const last = integer(args.ultimas, 1, 100, 30);
      const contact = view.conversation.contactName ?? view.conversation.title ?? "Contato";
      return {
        id: view.conversation.id, contato: view.conversation.title, telefone: view.conversation.contactPhone ? formatWhatsapp(view.conversation.contactPhone) : null, grupo: view.conversation.isGroup,
        precisaDeAtendimento: view.conversation.needsHuman, motivo: view.conversation.needsHumanReason, iaPausadaAte: view.conversation.pausedUntil ? when(new Date(view.conversation.pausedUntil)) : null,
        mensagens: view.messages.slice(-last).map((message) => ({ de: message.role === "USER" ? (message.authorName ?? contact) : message.kind === "human" ? `${message.authorName ?? "Equipe"} (equipe)` : "IA", texto: message.content.slice(0, 2000), em: when(new Date(message.createdAt)) })),
      };
    },
  },
  fromAssistant("resumo_financeiro", "Resumo financeiro"),
  fromAssistant("listar_lancamentos", "Lançamentos do financeiro"),
  {
    name: "resumo_creators",
    title: "Experts & Creators",
    description: "Experts e Creators num mês (padrão: atual): cupom, vendas confirmadas, valor vendido, comissão e situação do repasse do mês.",
    inputSchema: { type: "object", properties: { mes: { type: "string", description: "AAAA-MM" } }, additionalProperties: false },
    allowed: can("marketing"),
    mutates: false,
    async run(args) {
      const month = args.mes === undefined || args.mes === "" ? currentMonthKey() : parseMonthKey(args.mes);
      if (!month) return { erro: "Mês inválido. Use AAAA-MM." };
      const [influencers, totals, payouts] = await Promise.all([
        prisma.influencer.findMany({ include: { user: { select: { name: true } } } }),
        totalsByInfluencer(month),
        prisma.influencerPayout.findMany({ where: { month }, select: { influencerId: true, status: true, amountCents: true, paidAt: true } }),
      ]);
      const payoutOf = new Map(payouts.map((payout) => [payout.influencerId, payout]));
      const rows = influencers.map((influencer) => ({ influencer, totals: totalsOf(totals, influencer.id), payout: payoutOf.get(influencer.id) })).sort((a, b) => b.totals.commissionCents - a.totals.commissionCents || a.influencer.user.name.localeCompare(b.influencer.user.name));
      return {
        mes: monthName(month),
        creators: rows.map(({ influencer, totals: sales, payout }) => ({ id: influencer.id, nome: influencer.user.name, tipo: influencerTypeLabel[influencer.type], cupom: influencer.couponCode, ativo: influencer.active, vendas: sales.sales, valorVendido: formatCurrency(sales.amountCents), comissao: formatCurrency(sales.commissionCents), repasse: payout ? { situacao: payout.status === InfluencerPayoutStatus.PAID ? `pago em ${day(payout.paidAt)}` : "aprovado, a pagar", valor: formatCurrency(payout.amountCents) } : null })),
      };
    },
  },

  // ---------- ações ----------

  fromAssistant("cadastrar_aluno", "Cadastrar aluno", "Cadastra um novo aluno na hora: nome, e-mail, telefone com DDD e CPF (nascimento é opcional). Devolve a senha temporária e o link de pagamento uma única vez, para a pessoa enviar ao aluno. Confirme os dados antes de chamar."),
  {
    name: "gerar_link_pagamento",
    title: "Gerar link de pagamento",
    description: "Gera um link de uso único, o mesmo de Alunos › Novo aluno: a pessoa abre, preenche os dados e paga. Sem plano, ela escolhe entre os planos públicos; com plano_id (de listar_planos, inclusive oculto ou cortesia), entra direto nessa condição.",
    inputSchema: { type: "object", properties: { plano_id: { type: "string", description: "Id do plano (opcional)." } }, additionalProperties: false },
    allowed: (user) => canAccessFeature(user, "students") || canAccessFeature(user, "sales"),
    mutates: true,
    async run(args, { user }) {
      const planId = text(args.plano_id, 100);
      const plan = planId ? await findStaffPlan(planId) : null;
      if (planId && !plan) return { erro: "Este plano não está mais disponível. Use listar_planos." };
      const rawToken = createOpaqueToken();
      await prisma.paymentLink.create({ data: { tokenHash: hashOpaqueToken(rawToken), createdById: user.id, ...(plan ? paymentLinkTermsForPlan(plan) : {}) } });
      const name = plan ? planDisplayName(plan) : null;
      // O link é a credencial do checkout (o banco guarda só o hash): vai em mostrarUmaVez, que não entra no registro.
      return { resumo: name ? `Gerou um link de pagamento para o plano ${name}` : "Gerou um link de pagamento com escolha de plano", mostrarUmaVez: { link: portalUrl("STUDENT", `/pagamento/${rawToken}`) }, plano: name ?? "a pessoa escolhe entre os planos públicos", cortesia: Boolean(plan?.isCourtesy), usoUnico: true };
    },
  },
  {
    name: "congelar_plano",
    title: "Congelar plano",
    description: "Congela o plano de um aluno (lesão ou outra intercorrência), agora, numa data passada (até 60 dias) ou agendado (até 90 dias à frente). O vencimento fica parado e, na volta, avança os dias congelados. Cancela a cobrança automática do gateway (Pix Automático ou cartão recorrente) e os links de pagamento abertos.",
    inputSchema: { type: "object", properties: { aluno_id: { type: "string" }, inicio: { type: "string", description: "AAAA-MM-DD. Padrão: hoje." }, previsao_volta: { type: "string", description: "AAAA-MM-DD (opcional)." }, motivo: { type: "string" } }, required: ["aluno_id"], additionalProperties: false },
    allowed: canFreezePlan,
    mutates: true,
    destructive: true,
    async run(args, { user }) {
      const student = await findStudent(args.aluno_id);
      const startKey = text(args.inicio, 10) || todayKey();
      const result = await createPlanFreeze({ studentId: student.id, startKey, expectedEndKey: text(args.previsao_volta, 10) || null, reason: text(args.motivo, 300), actorName: user.name });
      return { resumo: `Congelou o plano de ${student.name} a partir de ${startKey.split("-").reverse().join("/")}`, aluno: student.name, situacao: result.state === "active" ? "congelado" : "agendado", diasRestantesDoPlano: result.remainingDays, cobrancaAutomaticaCancelada: result.canceledRecurrence, perfil: profileUrl(student.id) };
    },
  },
  {
    name: "ajustar_congelamento",
    title: "Descongelar ou ajustar congelamento",
    description: "Ajusta o congelamento de um aluno: descongelar (volta em data de hoje ou passada; o vencimento avança os dias parados), alterar_previsao (nova previsão de volta; vazio tira a previsão) ou cancelar_agendado (congelamento que ainda não começou).",
    inputSchema: { type: "object", properties: { aluno_id: { type: "string" }, acao: { type: "string", enum: ["descongelar", "alterar_previsao", "cancelar_agendado"] }, data: { type: "string", description: "AAAA-MM-DD. Descongelar: dia da volta (padrão: hoje). Alterar previsão: nova data." } }, required: ["aluno_id", "acao"], additionalProperties: false },
    allowed: canFreezePlan,
    mutates: true,
    async run(args, { user }) {
      const student = await findStudent(args.aluno_id);
      if (args.acao === "descongelar") {
        const returnKey = text(args.data, 10) || todayKey();
        const nextBillingAt = await resumePlanFreeze({ studentId: student.id, returnKey, actorName: user.name });
        return { resumo: `Descongelou o plano de ${student.name} (volta em ${returnKey.split("-").reverse().join("/")})`, aluno: student.name, proximoVencimento: day(nextBillingAt) };
      }
      if (args.acao === "alterar_previsao") {
        const expectedEndKey = text(args.data, 10) || null;
        await updateExpectedReturn({ studentId: student.id, expectedEndKey });
        return { resumo: expectedEndKey ? `Mudou a previsão de volta de ${student.name} para ${expectedEndKey.split("-").reverse().join("/")}` : `Tirou a previsão de volta de ${student.name}`, aluno: student.name };
      }
      if (args.acao === "cancelar_agendado") {
        await cancelScheduledPlanFreeze({ studentId: student.id, actorName: user.name });
        return { resumo: `Cancelou o congelamento agendado de ${student.name}`, aluno: student.name };
      }
      return { erro: "Ação inválida. Use descongelar, alterar_previsao ou cancelar_agendado." };
    },
  },
  {
    name: "ativar_ou_inativar_aluno",
    title: "Inativar ou reativar aluno",
    description: "Inativa ou reativa a conta de um aluno (só administradores). Inativar cancela a cobrança automática no gateway, encerra o congelamento, tira o acesso do aluno e encerra o plano. Reativar devolve o plano para aguardando pagamento (ou ativo, se for cortesia).",
    inputSchema: { type: "object", properties: { aluno_id: { type: "string" }, ativo: { type: "boolean", description: "false inativa; true reativa." } }, required: ["aluno_id", "ativo"], additionalProperties: false },
    allowed: (user) => isAdmin(user) && canAccessFeature(user, "students"),
    mutates: true,
    destructive: true,
    async run(args, { user }) {
      if (typeof args.ativo !== "boolean") return { erro: "Informe ativo: true ou false." };
      const student = await findStudent(args.aluno_id);
      const result = await setStudentActive({ studentId: student.id, active: args.ativo, actorName: user.name });
      if (result.unchanged) return { aviso: `${result.name} já estava ${result.active ? "ativo" : "inativo"}. Nada mudou.` };
      return { resumo: `${result.active ? "Reativou" : "Inativou"} ${result.name}`, aluno: result.name, conta: result.active ? "ativa" : "inativa", perfil: profileUrl(student.id) };
    },
  },
  {
    name: "avaliar_termo",
    title: "Validar termo de responsabilidade",
    description: "Valida o termo de responsabilidade assinado (GOV.BR) que o aluno enviou: aprovar, ou pedir_novo_envio com a explicação para o aluno. Só administradores e operadores. Use listar_alunos com termo_para_validar para ver os pendentes.",
    inputSchema: { type: "object", properties: { aluno_id: { type: "string" }, decisao: { type: "string", enum: ["aprovar", "pedir_novo_envio"] }, observacao: { type: "string", description: "Obrigatória para pedir novo envio: o aluno lê." } }, required: ["aluno_id", "decisao"], additionalProperties: false },
    allowed: (user) => canReviewTerms(user) && canAccessFeature(user, "students"),
    mutates: true,
    async run(args, { user }) {
      if (args.decisao !== "aprovar" && args.decisao !== "pedir_novo_envio") return { erro: "Decisão inválida. Use aprovar ou pedir_novo_envio." };
      const student = await findStudent(args.aluno_id);
      const result = await reviewLiabilityTerm({ studentId: student.id, action: args.decisao === "aprovar" ? "APPROVE" : "REJECT", note: text(args.observacao, 1000), reviewerId: user.id });
      return { resumo: result.status === "APPROVED" ? `Aprovou o termo de ${result.name}` : `Pediu novo envio do termo a ${result.name}`, aluno: result.name, termo: result.status === "APPROVED" ? "aprovado" : "novo envio pedido" };
    },
  },
  {
    name: "definir_vendedor",
    title: "Definir vendedor",
    description: "Define quem vendeu (o vendedor responsável) para um aluno, ou tira o vendedor. Vendedores são administradores e operadores ativos (resumo_vendas lista os que já venderam).",
    inputSchema: { type: "object", properties: { aluno_id: { type: "string" }, vendedor_id: { type: "string", description: "Nome ou id do vendedor. Vazio tira o vendedor." } }, required: ["aluno_id"], additionalProperties: false },
    allowed: can("sales"),
    mutates: true,
    idempotent: true,
    async run(args) {
      const student = await findStudent(args.aluno_id);
      const wanted = text(args.vendedor_id, 120);
      const seller = wanted ? matchPerson(await prisma.user.findMany({ where: { active: true, role: { in: [UserRole.ADMIN, UserRole.OPERATOR] } }, select: { id: true, name: true } }), wanted, "entre os vendedores (administradores e operadores ativos)") : null;
      await prisma.user.update({ where: { id: student.id }, data: { saleOwnerId: seller?.id ?? null } });
      return { resumo: seller ? `Definiu ${seller.name} como vendedor de ${student.name}` : `Tirou o vendedor de ${student.name}`, aluno: student.name, vendedor: seller?.name ?? null };
    },
  },
  {
    name: "criar_demanda",
    title: "Criar demanda",
    description: "Cria uma demanda (tarefa ou compromisso) num quadro de que a pessoa participa. Sem quadro, usa o quadro geral (ou o único). Sem coluna, entra na primeira. Responsáveis por nome ou id (padrão: a própria pessoa); quem passa a ser responsável recebe e-mail, como na tela.",
    inputSchema: { type: "object", properties: { titulo: { type: "string" }, quadro: { type: "string", description: "Nome ou id." }, coluna: { type: "string", description: "Nome ou id." }, data_hora: { type: "string", description: "AAAA-MM-DDTHH:mm, horário de Maceió (opcional)." }, descricao: { type: "string" }, responsaveis: { type: "array", items: { type: "string" }, description: "Nomes ou ids da equipe." } }, required: ["titulo"], additionalProperties: false },
    allowed: can("demands"),
    mutates: true,
    async run(args, { user }) {
      const title = text(args.titulo, 140);
      if (!title) return { erro: "Informe o título da demanda." };
      const scheduledAt = args.data_hora === undefined || args.data_hora === "" ? null : parseLocalDateTime(args.data_hora);
      if (scheduledAt === null && args.data_hora) return { erro: "Data e hora inválidas. Use AAAA-MM-DDTHH:mm." };
      const board = pickBoard(await myBoards(user.id), text(args.quadro, 80));
      const column = pickColumn(board, text(args.coluna, 80));
      const assignees = args.responsaveis === undefined ? await resolveAssignees([user.id]) : await resolveAssignees(args.responsaveis);
      const last = await prisma.demand.aggregate({ where: { workAreaId: board.id, columnId: column.id }, _max: { position: true } });
      const description = text(args.descricao, 3000);
      const demand = await prisma.demand.create({ data: { workAreaId: board.id, columnId: column.id, createdById: user.id, title, description: description || null, scheduledAt, position: (last._max.position ?? -1) + 1, assignees: { createMany: { data: assignees.map((person) => ({ userId: person.id })) } } }, include: demandInclude });
      await notifyAssignees(assignees, user.id, demand, board);
      return { resumo: `Criou a demanda “${title}” no quadro ${board.name}${scheduledAt ? ` para ${when(scheduledAt)}` : ""}`, demanda: demandView(demand), link: `${managementAppUrl()}/admin/demandas/${board.id}` };
    },
  },
  {
    name: "atualizar_demanda",
    title: "Atualizar demanda",
    description: "Altera uma demanda: título, descrição, coluna (mover), data e hora (vazio tira a data), concluída (true conclui; false reabre) e responsáveis (a lista nova substitui a atual; quem entra recebe e-mail). Envie só o que muda.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, titulo: { type: "string" }, descricao: { type: "string" }, coluna: { type: "string", description: "Nome ou id." }, data_hora: { type: "string", description: "AAAA-MM-DDTHH:mm, ou vazio para tirar." }, concluida: { type: "boolean" }, responsaveis: { type: "array", items: { type: "string" } } }, required: ["id"], additionalProperties: false },
    allowed: can("demands"),
    mutates: true,
    idempotent: true,
    async run(args, { user }) {
      const existing = await memberDemand(args.id, user.id);
      const title = args.titulo === undefined ? undefined : text(args.titulo, 140);
      if (title === "") return { erro: "O título não pode ficar vazio." };
      const description = args.descricao === undefined ? undefined : text(args.descricao, 3000);
      const column = args.coluna === undefined ? null : pickColumn(existing.workArea, text(args.coluna, 80));
      const scheduledAt = args.data_hora === undefined ? undefined : args.data_hora === "" ? null : parseLocalDateTime(args.data_hora);
      if (scheduledAt === null && args.data_hora) return { erro: "Data e hora inválidas. Use AAAA-MM-DDTHH:mm, ou vazio para tirar a data." };
      if (args.concluida !== undefined && typeof args.concluida !== "boolean") return { erro: "concluida deve ser true ou false." };
      const assignees = args.responsaveis === undefined ? null : await resolveAssignees(args.responsaveis);
      const moving = column && column.id !== existing.columnId;
      const position = moving ? ((await prisma.demand.aggregate({ where: { workAreaId: existing.workAreaId, columnId: column.id }, _max: { position: true } }))._max.position ?? -1) + 1 : undefined;
      const updated = await prisma.demand.update({
        where: { id: existing.id },
        data: {
          ...(title ? { title } : {}), ...(description !== undefined ? { description: description || null } : {}),
          ...(moving ? { columnId: column.id, position } : {}), ...(scheduledAt !== undefined ? { scheduledAt } : {}),
          ...(typeof args.concluida === "boolean" ? { completedAt: args.concluida ? new Date() : null } : {}),
          ...(assignees ? { assignees: { deleteMany: {}, createMany: { data: assignees.map((person) => ({ userId: person.id })) } } } : {}),
        },
        include: demandInclude,
      });
      if (assignees) {
        const before = new Set(existing.assignees.map((item) => item.userId));
        await notifyAssignees(assignees.filter((person) => !before.has(person.id)), user.id, updated, { id: existing.workAreaId, name: existing.workArea.name });
      }
      const changes = [title ? "título" : null, description !== undefined ? "descrição" : null, moving ? `coluna ${column.name}` : null, scheduledAt !== undefined ? (scheduledAt ? `data ${when(scheduledAt)}` : "sem data") : null, typeof args.concluida === "boolean" ? (args.concluida ? "concluída" : "reaberta") : null, assignees ? "responsáveis" : null].filter(Boolean);
      return { resumo: `Atualizou a demanda “${updated.title}”${changes.length ? ` (${changes.join(", ")})` : ""}`, demanda: demandView(updated) };
    },
  },
  {
    name: "excluir_demanda",
    title: "Excluir demanda",
    description: "Exclui uma demanda de um quadro de que a pessoa participa. Não dá para desfazer: para tirar da frente sem apagar, conclua com atualizar_demanda.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    allowed: can("demands"),
    mutates: true,
    destructive: true,
    async run(args, { user }) {
      const demand = await memberDemand(args.id, user.id);
      await prisma.demand.delete({ where: { id: demand.id } });
      return { resumo: `Excluiu a demanda “${demand.title}” do quadro ${demand.workArea.name}`, id: demand.id };
    },
  },
  {
    name: "responder_whatsapp",
    title: "Responder no WhatsApp",
    description: "Envia uma mensagem numa conversa do WhatsApp da Pace Lab, em nome da equipe (sai pelo número da Pace Lab, como na tela do assistente). A IA para de responder nessa conversa por algumas horas e a conversa deixa de pedir atendimento. Mostre o texto à pessoa e confirme antes de enviar.",
    inputSchema: { type: "object", properties: { conversa_id: { type: "string" }, texto: { type: "string", description: "Até 4.000 caracteres." } }, required: ["conversa_id", "texto"], additionalProperties: false },
    allowed: canUseWhatsAppInbox,
    mutates: true,
    openWorld: true,
    async run(args, { user }) {
      const message = text(args.texto, 4000);
      if (!message) return { erro: "Escreva a mensagem." };
      const id = text(args.conversa_id, 60);
      const conversation = await prisma.aiConversation.findFirst({ where: { id, channel: AiChannel.WHATSAPP }, select: { title: true, contactName: true } });
      if (!conversation) return { erro: "Conversa não encontrada. Use listar_conversas_whatsapp para achar o id." };
      try { await sendHumanReply(id, message, { id: user.id, name: user.name }); }
      catch (error) { return { erro: error instanceof Error ? error.message : "Não foi possível enviar." }; }
      const pauseHours = (await getWhatsAppRecord())?.pauseHours ?? 12;
      return { resumo: `Respondeu no WhatsApp para ${conversation.title ?? conversation.contactName ?? "o contato"}`, enviado: true, iaPausadaPorHoras: pauseHours };
    },
  },
  {
    name: "atualizar_conversa_whatsapp",
    title: "Resolver ou pausar conversa do WhatsApp",
    description: "Na conversa do WhatsApp: resolver (tira o pedido de atendimento), pausar_ia (a IA para de responder por algumas horas) ou retomar_ia (a IA volta a responder).",
    inputSchema: { type: "object", properties: { conversa_id: { type: "string" }, acao: { type: "string", enum: ["resolver", "pausar_ia", "retomar_ia"] } }, required: ["conversa_id", "acao"], additionalProperties: false },
    allowed: canUseWhatsAppInbox,
    mutates: true,
    idempotent: true,
    async run(args) {
      const id = text(args.conversa_id, 60);
      const hours = (await getWhatsAppRecord())?.pauseHours ?? 12;
      const data = args.acao === "resolver" ? { needsHuman: false, needsHumanReason: null } : args.acao === "pausar_ia" ? { aiPausedUntil: new Date(Date.now() + hours * 3_600_000) } : args.acao === "retomar_ia" ? { aiPausedUntil: null } : null;
      if (!data) return { erro: "Ação inválida. Use resolver, pausar_ia ou retomar_ia." };
      const conversation = await prisma.aiConversation.findFirst({ where: { id, channel: AiChannel.WHATSAPP }, select: { title: true, contactName: true } });
      if (!conversation) return { erro: "Conversa não encontrada. Use listar_conversas_whatsapp para achar o id." };
      await prisma.aiConversation.updateMany({ where: { id, channel: AiChannel.WHATSAPP }, data });
      const who = conversation.title ?? conversation.contactName ?? "contato";
      return { resumo: args.acao === "resolver" ? `Resolveu a conversa com ${who}` : args.acao === "pausar_ia" ? `Pausou a IA por ${hours} h na conversa com ${who}` : `Retomou a IA na conversa com ${who}`, ...(args.acao === "pausar_ia" ? { iaPausadaPorHoras: hours } : {}) };
    },
  },
  fromAssistant("lancar_financeiro", "Lançar no financeiro", "Registra na hora um lançamento manual no financeiro (só administradores): entrada ou saída, com título, valor em reais e data. Custos fixos se repetem todo mês. Confirme os dados antes de chamar."),
  fromAssistant("remover_lancamento", "Remover lançamento", "Remove na hora um lançamento manual do financeiro pelo id (use listar_lancamentos). Só administradores. Não dá para desfazer."),
];

export function toolsFor(user: McpUser) {
  return tools.filter((tool) => tool.allowed(user));
}

export function findMcpTool(name: string, user: McpUser) {
  return toolsFor(user).find((tool) => tool.name === name) ?? null;
}

/** Todas as ferramentas, para a tela do conector mostrar o que cada pessoa pode fazer. */
export function allMcpTools() {
  return tools;
}

export { userMessage };
