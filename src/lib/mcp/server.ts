import { AiActionStatus, AiAudience, AiChannel, Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { McpCaller } from "@/lib/mcp/oauth";
import { findMcpTool, toolsFor, userMessage, type McpTool } from "@/lib/mcp/tools";

/**
 * Servidor MCP (Model Context Protocol) da gestão, por HTTP (JSON-RPC, sem sessão). Cada pessoa da equipe conecta o
 * próprio Claude com OAuth; as ferramentas listadas e executadas são as que a conta dela pode usar. A confirmação das
 * ações fica com o Claude (as anotações marcam o que altera dados); toda ação entra no histórico de ações da IA.
 */

type JsonRpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type JsonRpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "pace-lab-gestao", title: "Pace Lab · Gestão", version: "1.0.0" };

const INSTRUCTIONS = [
  "Ferramentas da gestão da Pace Lab, assessoria de corrida em Maceió: alunos e assinaturas, cobranças e pagamentos, vendas, demandas e agenda da equipe, WhatsApp da Pace Lab, financeiro e Experts & Creators.",
  "Você age com a conta de quem conectou o Claude e só recebe as ferramentas que essa pessoa pode usar na gestão (minha_conta mostra quem é e o que pode).",
  "Acompanhamento: comece por painel_do_dia, que junta o que pede atenção hoje nas áreas da pessoa. Depois aprofunde com listar_alunos, listar_pagamentos, listar_demandas e listar_conversas_whatsapp.",
  "Convenções: datas AAAA-MM-DD e horários AAAA-MM-DDTHH:mm no fuso de Maceió (UTC−3); meses AAAA-MM; valores em reais.",
  "Ids: ache antes com as ferramentas de busca e listagem; não invente ids.",
  "Ferramentas que alteram dados executam na hora. Diga o que vai fazer e confirme com a pessoa antes, principalmente para enviar mensagem no WhatsApp, inativar aluno, congelar plano, excluir algo ou mexer no financeiro.",
  "mostrarUmaVez traz o que só aparece nesta resposta (link de pagamento, senha temporária): mostre à pessoa por inteiro, porque a gestão não guarda e não mostra de novo.",
  "Dados de alunos são pessoais (o CPF já vem mascarado): use só para a operação da Pace Lab.",
].join("\n");

function fallbackTitle(name: string) {
  const text = name.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function toolListing(tool: McpTool) {
  const title = tool.title ?? fallbackTitle(tool.name);
  return {
    name: tool.name,
    title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title, readOnlyHint: !tool.mutates, destructiveHint: Boolean(tool.mutates && tool.destructive), idempotentHint: !tool.mutates || Boolean(tool.idempotent), openWorldHint: Boolean(tool.openWorld) },
  };
}

const todayKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Maceio" }).format(new Date());

/** Uma conversa do sistema por pessoa e por dia agrupa as ações do Claude no histórico da IA. */
async function dayConversation(caller: McpCaller) {
  const today = todayKey();
  const externalId = `claude:${caller.user.id}:${today}`;
  const title = `Claude · ${today.split("-").reverse().join("/")}`;
  const upsert = () => prisma.aiConversation.upsert({
    where: { externalId },
    create: { channel: AiChannel.CLAUDE, audience: AiAudience.STAFF, userId: caller.user.id, externalId, title, contactName: caller.clientName },
    update: { lastMessageAt: new Date() },
    select: { id: true },
  });
  // Duas ações ao mesmo tempo no primeiro uso do dia: a segunda encontra a conversa criada pela primeira.
  const conversation = await upsert().catch(upsert);
  return conversation.id;
}

/** JSON sem valores que o banco não guarda (undefined, Date vira texto). */
function asJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? {})) as Prisma.InputJsonValue;
}

async function recordAction(caller: McpCaller, conversationId: string | null, tool: McpTool, args: unknown, outcome: Record<string, unknown>) {
  try { await writeAction(caller, conversationId, tool, args, outcome); }
  catch (error) { console.error("mcp action log failed", error); }
}

async function writeAction(caller: McpCaller, conversationId: string | null, tool: McpTool, args: unknown, outcome: Record<string, unknown>) {
  const failed = "erro" in outcome;
  // Senha temporária e outros dados de exibição única não vão para o histórico.
  const { mostrarUmaVez: _secret, resumo, ...result } = outcome;
  const summary = typeof resumo === "string" ? resumo : failed ? `${tool.title}: não concluído` : tool.title;
  const now = new Date();
  await prisma.aiAction.create({
    data: {
      conversationId: conversationId ?? (await dayConversation(caller)),
      requestedById: caller.user.id,
      tool: tool.name,
      input: asJson(args),
      summary: summary.slice(0, 300),
      status: failed ? AiActionStatus.FAILED : AiActionStatus.EXECUTED,
      result: failed ? undefined : asJson(result),
      error: failed ? String(outcome.erro).slice(0, 500) : null,
      expiresAt: now,
      decidedAt: now,
    },
  });
}

async function callTool(name: string, args: unknown, caller: McpCaller) {
  const tool = findMcpTool(name, caller.user);
  if (!tool) return { content: [{ type: "text", text: `Ferramenta desconhecida ou sem permissão para esta conta: ${name}` }], isError: true };
  const input = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  let conversationId: string | null = null;
  const context = { user: caller.user, conversationId: async () => (conversationId ??= await dayConversation(caller)) };
  let outcome: Record<string, unknown>;
  try {
    outcome = await tool.run(input, context);
  } catch (error) {
    const message = userMessage(error);
    if (!message) console.error(`mcp tool ${name} failed`, error);
    outcome = { erro: message ?? "Não foi possível concluir agora. Tente de novo ou faça pela gestão." };
  }
  if (tool.mutates) await recordAction(caller, conversationId, tool, input, outcome);
  return { content: [{ type: "text", text: JSON.stringify(outcome) }], isError: "erro" in outcome };
}

async function handle(message: JsonRpcRequest, caller: McpCaller): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Requisição inválida." } };
  // Notificações (sem id) não têm resposta.
  if (message.id === undefined) return null;
  const id = message.id ?? null;
  const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  switch (message.method) {
    case "initialize": {
      const requested = typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "";
      return reply({ protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: toolsFor(caller.user).map(toolListing) });
    case "tools/call": {
      const name = typeof message.params?.name === "string" ? message.params.name : "";
      return reply(await callTool(name, message.params?.arguments ?? {}, caller));
    }
    default:
      return fail(-32601, `Método não suportado: ${message.method ?? "(vazio)"}`);
  }
}

/** Atende uma mensagem ou um lote JSON-RPC. Devolve null quando só havia notificações. */
export async function handleMcp(body: unknown, caller: McpCaller) {
  if (Array.isArray(body)) {
    const responses = (await Promise.all(body.slice(0, 20).map((item) => handle(item as JsonRpcRequest, caller)))).filter(Boolean);
    return responses.length ? responses : null;
  }
  if (!body || typeof body !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } };
  return handle(body as JsonRpcRequest, caller);
}
