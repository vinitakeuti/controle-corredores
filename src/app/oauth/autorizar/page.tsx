import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthHeading, AuthLayout } from "@/components/auth-layout";
import { ClaudeConsent } from "@/components/claude/consent";
import { LoginForm } from "@/components/login-form";
import { defaultPathForRole, getCurrentUser, isStaffRole } from "@/lib/auth";
import { AUTHORIZE_FIELDS, oauthOrigin, redirectHost, validateAuthorizeRequest, type OAuthParams } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Conectar o Claude · Pace Lab", robots: { index: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const brand = { brandTitle: "A operação na conversa.", brandLead: "Alunos, cobranças, demandas e WhatsApp no seu Claude, com as permissões da sua conta." };

/** Endpoint de autorização do OAuth: a pessoa da equipe entra (se precisar), revisa o pedido do Claude e permite ou recusa. */
export default async function AuthorizeClaudePage({ searchParams }: Props) {
  const raw = await searchParams;
  const params: OAuthParams = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
  const check = await validateAuthorizeRequest(params, oauthOrigin(await headers()));
  if (!check.ok && "redirect" in check) redirect(check.redirect);
  if (!check.ok) {
    return <AuthLayout {...brand}>
      <AuthHeading context="Claude" title="Não deu para conectar." lead={check.fatal} />
      <Link className="btn btn-secondary btn-block" href="/admin/claude">Ver como conectar</Link>
    </AuthLayout>;
  }

  const user = await getCurrentUser();
  if (!user) {
    return <AuthLayout {...brand}>
      <AuthHeading context="Claude" title="Conectar o Claude." lead={<>Entre com a sua conta da gestão para autorizar o <b>{check.request.clientName}</b>.</>} />
      <LoginForm stayOnPage />
    </AuthLayout>;
  }
  if (!isStaffRole(user.role)) {
    return <AuthLayout {...brand}>
      <AuthHeading context="Claude" title="Só para a equipe." lead="A conexão do Claude é para quem trabalha na gestão da Pace Lab. Esta conta não tem acesso a ela." />
      <Link className="btn btn-secondary btn-block" href={defaultPathForRole(user.role)}>Voltar</Link>
    </AuthLayout>;
  }

  const request = Object.fromEntries(AUTHORIZE_FIELDS.map((field) => [field, (params[field] ?? "").slice(0, 500)]));
  return <AuthLayout {...brand}>
    <AuthHeading context="Claude" title="Conectar o Claude." lead={<><b>{check.request.clientName}</b> quer acessar a gestão da Pace Lab com a sua conta.</>} />
    <dl className="kv-list consent-facts">
      <div><dt>Conta</dt><dd>{user.name}<span className="kv-note">{user.email}</span></dd></div>
      <div><dt>Aplicativo</dt><dd>{check.request.clientName}</dd></div>
      <div><dt>Volta para</dt><dd>{redirectHost(check.request.redirectUri)}</dd></div>
      <div><dt>Acesso</dt><dd>Consultar e agir nas áreas liberadas para você</dd></div>
    </dl>
    <p className="auth-helper">O Claude vê e faz só o que a sua conta pode fazer aqui, e cada ação dele fica registrada na gestão. Só permita se foi você que pediu esta conexão agora. Para desconectar, use Claude, no menu da gestão.</p>
    <ClaudeConsent request={request} />
  </AuthLayout>;
}
