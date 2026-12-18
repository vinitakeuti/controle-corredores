import type { Metadata } from "next";
import { AiChannel, UserRole } from "@/generated/prisma/enums";
import { AppShell } from "@/components/app-shell";
import { ClaudeConnectorUrl, ClaudeGrants } from "@/components/claude/connections";
import { PageHeader } from "@/components/ui/page-header";
import { StatusPill } from "@/components/ui/status-pill";
import { requireStaff } from "@/lib/auth";
import { listGrants, MCP_PATH } from "@/lib/mcp/oauth";
import { toolsFor } from "@/lib/mcp/tools";
import { managementAppUrl } from "@/lib/portal";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Claude · Pace Lab" };

const dateTime = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Maceio", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Conector do Claude: cada pessoa da equipe conecta o próprio Claude (e o Claude Duet) com a própria conta. */
export default async function ClaudePage() {
  const user = await requireStaff();
  const isAdmin = user.role === UserRole.ADMIN;
  const tools = toolsFor(user);
  const [grants, actions] = await Promise.all([
    listGrants(isAdmin ? undefined : user.id),
    prisma.aiAction.findMany({ where: { conversation: { channel: AiChannel.CLAUDE }, ...(isAdmin ? {} : { requestedById: user.id }) }, orderBy: { createdAt: "desc" }, take: 20, select: { id: true, summary: true, status: true, error: true, createdAt: true, requestedById: true } }),
  ]);
  const people = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(actions.map((action) => action.requestedById).filter((id): id is string => Boolean(id)))] } }, select: { id: true, name: true } })).map((person) => [person.id, person.name]));
  const reads = tools.filter((tool) => !tool.mutates);
  const writes = tools.filter((tool) => tool.mutates);

  return <AppShell user={user} current="claude">
    <PageHeader context={{ label: "Operação" }} title="Claude." lead="Conecte o seu Claude à gestão para acompanhar a operação e agir pela conversa ou pelo Claude Duet. Ele usa a sua conta: vê e faz só o que você pode fazer aqui." />

    <section className="section-block" aria-labelledby="claude-connect-title">
      <div className="section-head"><div>
        <h2 className="section-title" id="claude-connect-title">Conectar o seu Claude</h2>
        <p className="section-lead">Cada pessoa da equipe conecta o próprio Claude e entra com a própria conta da gestão.</p>
      </div></div>
      <ClaudeConnectorUrl url={`${managementAppUrl()}${MCP_PATH}`} />
      <ol className="claude-steps">
        <li><p><strong>Adicione o conector no Claude.</strong> Em Conectores, adicione um conector personalizado com o endereço acima. No plano Team, quem é dono da organização adiciona uma vez e cada pessoa só conecta.</p></li>
        <li><p><strong>Entre e permita.</strong> Ao clicar em Conectar, a gestão abre: entre com a sua conta e toque em Permitir acesso.</p></li>
        <li><p><strong>Peça pela conversa.</strong> O Claude Duet usa os conectores da sua conta do Claude. Comece com “o que pede atenção hoje na Pace Lab?”.</p></li>
      </ol>
    </section>

    <section className="section-block" aria-labelledby="claude-tools-title">
      <div className="section-head"><div>
        <h2 className="section-title" id="claude-tools-title">O que ele pode fazer com a sua conta</h2>
        <p className="section-lead">Segue as áreas e permissões da sua conta. O Claude é orientado a confirmar com você antes de agir, e cada ação fica registrada aqui embaixo.</p>
      </div></div>
      <div className="claude-capabilities">
        <div><h3>Consultar</h3><ul>{reads.map((tool) => <li key={tool.name}>{tool.title}</li>)}</ul></div>
        <div><h3>Agir</h3>{writes.length ? <ul>{writes.map((tool) => <li key={tool.name}>{tool.title}</li>)}</ul> : <p className="section-lead">Nenhuma ação liberada para a sua conta.</p>}</div>
      </div>
    </section>

    <section className="section-block" aria-labelledby="claude-grants-title">
      <div className="section-head"><div>
        <h2 className="section-title" id="claude-grants-title">{isAdmin ? "Conexões da equipe" : "Suas conexões"}</h2>
        <p className="section-lead">{isAdmin ? "Todos os Claude conectados à gestão. Desconectar corta o acesso na hora." : "Desconectar corta o acesso na hora. Para voltar, conecte de novo pelo Claude."}</p>
      </div></div>
      <ClaudeGrants showPerson={isAdmin} currentUserId={user.id} grants={grants.map((grant) => ({ id: grant.id, app: grant.client.name, person: grant.user.name, personId: grant.user.id, connectedAt: dateTime.format(grant.createdAt), lastUsedAt: grant.lastUsedAt ? dateTime.format(grant.lastUsedAt) : null }))} />
    </section>

    <section className="section-block" aria-labelledby="claude-actions-title">
      <div className="section-head"><div>
        <h2 className="section-title" id="claude-actions-title">Últimas ações do Claude</h2>
        <p className="section-lead">{isAdmin ? "O que o Claude fez na gestão, de toda a equipe." : "O que o Claude fez na gestão com a sua conta."} Consultas não entram aqui.</p>
      </div></div>
      {actions.length ? <ul className="data-rows claude-actions">
        {actions.map((action) => <li key={action.id}>
          <span className="row-title">{action.summary}</span>
          <StatusPill tone={action.status === "EXECUTED" ? "positive" : "danger"}>{action.status === "EXECUTED" ? "Feita" : "Não concluída"}</StatusPill>
          <span className="row-meta">
            {isAdmin ? <span>{(action.requestedById && people.get(action.requestedById)) || "Desconhecido"}</span> : null}
            <span>{dateTime.format(action.createdAt)}</span>
            {action.error ? <span className="cell-danger">{action.error}</span> : null}
          </span>
        </li>)}
      </ul> : <div className="state-empty"><strong>Nenhuma ação ainda.</strong><p>Quando o Claude cadastrar, congelar, responder ou mudar algo na gestão, aparece aqui.</p></div>}
    </section>
  </AppShell>;
}
