"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { Feedback } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { BillingReminderStatus } from "@/lib/billing-reminders";

type Template = "password-reset" | "payment-failed" | "payment-paid" | "due-tomorrow" | "payment-overdue";
const labels: Record<Template, string> = { "password-reset": "Redefinição de senha", "payment-failed": "Falha no pagamento", "payment-paid": "Pagamento confirmado", "due-tomorrow": "Vencimento amanhã", "payment-overdue": "Mensalidade em atraso" };
const triggerLabels = { AUTOMATIC: "automática", MANUAL: "manual", EXTERNAL: "cron externo" } as const;

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

function runMoment(iso: string) {
  const date = new Date(iso);
  const day = new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "short", timeZone: "America/Maceio" }).format(date);
  const time = new Intl.DateTimeFormat("pt-BR", { timeStyle: "short", timeZone: "America/Maceio" }).format(date);
  return `${day} às ${time}`;
}

function automaticWarning(status: BillingReminderStatus) {
  if (status.automaticNeverRan) return "A verificação automática ainda não rodou. Ela começa a partir das 09h depois que o serviço reinicia com esta versão.";
  if (status.automaticStale) return "A verificação automática não roda há mais de um dia. Reinicie o serviço no EasyPanel e confira os logs.";
  return null;
}

function lastRunText(status: BillingReminderStatus) {
  const run = status.lastRun;
  if (!run) return "Nenhuma verificação registrada ainda.";
  const when = `Última verificação: ${runMoment(run.startedAt)} (${triggerLabels[run.trigger] ?? run.trigger})`;
  if (run.error) return `${when}. ${run.error}`;
  if (!run.finished) return `${when}. Em andamento.`;
  if (!run.sent && !run.failed) return `${when}. Nenhum aviso pendente.`;
  return `${when}. ${plural(run.sent, "e-mail enviado", "e-mails enviados")}${run.failed ? `, ${plural(run.failed, "com falha", "com falha")}` : ""}.`;
}

export function EmailTestingPanel({ initialRecipient, configured, host, reminders }: { initialRecipient: string; configured: boolean; host: string | null; reminders: BillingReminderStatus }) {
  const router = useRouter();
  const [recipient, setRecipient] = useState(initialRecipient);
  const [type, setType] = useState<Template>("password-reset");
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [success, setSuccess] = useState("");
  const [error, setError] = useState("");
  async function sendPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setLoading(true); setSuccess(""); setError("");
    try {
      const response = await fetch("/api/admin/email/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recipient, type }) });
      const data = await response.json();
      if (response.ok) setSuccess(`Pronto: ${data.message}`); else setError(data.error ?? "Não foi possível enviar o teste.");
    } catch { setError("Não foi possível conectar ao servidor."); } finally { setLoading(false); router.refresh(); }
  }
  async function runReminders() {
    setRunning(true); setSuccess(""); setError("");
    try {
      const response = await fetch("/api/admin/email/reminders", { method: "POST" });
      const data = await response.json();
      if (response.ok) {
        const parts = [plural(data.dueTomorrow.sent, "lembrete de vencimento", "lembretes de vencimento"), plural(data.overdue.sent, "aviso de atraso", "avisos de atraso")];
        const failures = data.failed ? ` ${plural(data.failed, "envio falhou", "envios falharam")}; veja o motivo no registro abaixo.` : "";
        setSuccess(data.sent || data.failed ? `Verificação concluída: ${parts.join(" e ")} enviados.${failures}` : "Verificação concluída: nenhum aviso pendente agora.");
      } else setError(data.error ?? "Não foi possível executar os lembretes.");
    } catch { setError("Não foi possível conectar ao servidor."); } finally { setRunning(false); router.refresh(); }
  }
  return <section className="section-block email-test" aria-labelledby="email-test-title">
    <div className="section-head">
      <div><h2 className="section-title" id="email-test-title">E-mails da Pace Lab</h2><p className="section-lead">Envie uma prévia dos modelos. Os testes também aparecem no registro de envios abaixo.</p></div>
      <StatusPill tone={configured ? "positive" : "warning"}>{configured ? "SMTP configurado" : "SMTP pendente"}</StatusPill>
    </div>
    <p className="message" data-tone={configured ? "neutral" : "warning"}><Icon name={configured ? "info" : "alert"} /><span>{configured ? `Servidor configurado: ${host}. Os e-mails reais são enviados após os eventos de senha, equipe, demandas e pagamento, e nos lembretes de cobrança.` : "Adicione as variáveis SMTP no EasyPanel e reinicie o serviço para liberar envios."}</span></p>
    <form className="email-preview-form" onSubmit={sendPreview}>
      <div className="form-field"><label htmlFor="email-test-recipient">Enviar teste para</label><input className="control" id="email-test-recipient" type="email" value={recipient} onChange={(event) => setRecipient(event.target.value)} required /></div>
      <div className="form-field"><label htmlFor="email-test-template">Modelo</label><select className="control" id="email-test-template" value={type} onChange={(event) => setType(event.target.value as Template)}>{Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
      <button className="btn btn-primary" type="submit" disabled={!configured || loading} aria-busy={loading}><Icon name="mail" />{loading ? "Enviando..." : "Enviar e-mail de teste"}</button>
    </form>
    <div className="email-reminders">
      <div className="email-reminders-copy">
        <strong>Lembretes de cobrança</strong>
        <p>Todo dia, a partir das 09h, o sistema avisa quem vence amanhã e quem está com a mensalidade em atraso. Ninguém recebe o mesmo aviso duas vezes.</p>
        <p className="email-reminders-last" data-tone={reminders.lastRun?.error || reminders.lastRun?.failed ? "warning" : undefined}>{lastRunText(reminders)}</p>
        {automaticWarning(reminders) ? <p className="email-reminders-last" data-tone={reminders.automaticStale ? "warning" : undefined}>{automaticWarning(reminders)}</p> : null}
      </div>
      <button className="btn btn-secondary" type="button" disabled={!configured || running} aria-busy={running} onClick={runReminders}>{running ? "Verificando..." : "Verificar agora"}</button>
    </div>
    <Feedback success={success} error={error} />
  </section>;
}
