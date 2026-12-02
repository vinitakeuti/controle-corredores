"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Feedback } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { daysBetween, formatDateKey, isDateKey, shiftDateKey } from "@/lib/maceio-date";
import type { PlanFreezeEntry } from "@/lib/plan-freeze";

type Props = {
  studentId: string;
  studentFirstName: string;
  canManage: boolean;
  todayKey: string;
  blocker: string | null;
  paidUntilKey: string | null;
  pixAutomaticActive: boolean;
  appmaxRecurrence: "CARD" | "PIX" | null;
  current: PlanFreezeEntry | null;
  history: PlanFreezeEntry[];
};

type Mode = "idle" | "confirm" | "resume" | "edit-return" | "cancel";

// Limites iguais aos do servidor (src/lib/plan-freeze.ts).
const MAX_PAST_DAYS = 60;
const MAX_FUTURE_DAYS = 90;
const MAX_LENGTH_DAYS = 365;

function days(count: number) {
  return `${count} ${count === 1 ? "dia" : "dias"}`;
}

function relativeDay(key: string, todayKey: string) {
  const diff = daysBetween(todayKey, key);
  if (diff === 0) return "hoje";
  if (diff === 1) return "amanhã";
  if (diff === -1) return "ontem";
  return diff > 0 ? `em ${days(diff)}` : `há ${days(-diff)}`;
}

async function send(studentId: string, method: "POST" | "PATCH", body: Record<string, unknown>) {
  const response = await fetch(`/api/admin/students/${encodeURIComponent(studentId)}/freeze`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Não foi possível atualizar o congelamento.");
  return data as Record<string, unknown>;
}

function FreezeHistory({ entries }: { entries: PlanFreezeEntry[] }) {
  if (!entries.length) return null;
  return <div className="freeze-history">
    <h3 className="freeze-history-title">Congelamentos anteriores</h3>
    <ul>{entries.map((entry) => <li key={entry.id}>
      <span className="freeze-history-period">{formatDateKey(entry.startKey)}{entry.endKey ? ` → ${formatDateKey(entry.endKey)}` : ""}</span>
      {entry.state === "canceled"
        ? <span className="freeze-history-meta">Agendamento cancelado{entry.endedByName ? ` · ${entry.endedByName}` : ""}</span>
        : <span className="freeze-history-meta">{days(entry.frozenDays ?? 0)} congelado{entry.frozenDays === 1 ? "" : "s"}{entry.remainingDays !== null ? ` · ${days(entry.remainingDays)} guardado${entry.remainingDays === 1 ? "" : "s"}` : ""}{entry.resumedBillingKey ? ` · vencimento na volta: ${formatDateKey(entry.resumedBillingKey)}` : ""}</span>}
      <span className="freeze-history-meta">{entry.reason ? `${entry.reason} · ` : ""}por {entry.createdByName}{entry.state === "ended" && entry.endedByName ? `, encerrado por ${entry.endedByName}` : ""}</span>
    </li>)}</ul>
  </div>;
}

export function StudentPlanFreeze({ studentId, studentFirstName, canManage, todayKey, blocker, paidUntilKey, pixAutomaticActive, appmaxRecurrence, current, history }: Props) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("idle");
  const [pending, setPending] = useState(false);
  const [success, setSuccess] = useState("");
  const [error, setError] = useState("");
  const [startDate, setStartDate] = useState(todayKey);
  const [endDate, setEndDate] = useState("");
  const [reason, setReason] = useState("");
  const [returnDate, setReturnDate] = useState(todayKey);
  const [expectedReturn, setExpectedReturn] = useState(current?.expectedEndKey ?? "");

  // Sem permissão e sem nada a mostrar: a seção não aparece.
  if (!canManage && !current && !history.length) return null;

  async function run(action: () => Promise<string>) {
    setPending(true); setError(""); setSuccess("");
    try {
      setSuccess(await action());
      setMode("idle");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível conectar ao servidor.");
    } finally {
      setPending(false);
    }
  }

  const titleId = `plan-freeze-${studentId}`;
  const pill = current?.state === "active" ? <StatusPill tone="info">Congelado</StatusPill> : current?.state === "scheduled" ? <StatusPill tone="warning">Congelamento agendado</StatusPill> : null;

  // Prévia do formulário: quantos dias restam a partir do início escolhido.
  const startValid = isDateKey(startDate) && daysBetween(startDate, todayKey) <= MAX_PAST_DAYS && daysBetween(todayKey, startDate) <= MAX_FUTURE_DAYS;
  const endValid = !endDate || (isDateKey(endDate) && startValid && daysBetween(startDate, endDate) >= 1 && daysBetween(startDate, endDate) <= MAX_LENGTH_DAYS);
  const remaining = startValid && paidUntilKey ? daysBetween(startDate, paidUntilKey) : null;
  const canSubmit = startValid && endValid && remaining !== null && remaining >= 1;
  const scheduled = startValid && startDate > todayKey;

  let body: React.ReactNode;
  if (current?.state === "active") {
    const resumeValid = isDateKey(returnDate) && returnDate >= current.startKey && returnDate <= todayKey;
    const resumedKey = resumeValid && current.paidUntilKey ? shiftDateKey(current.paidUntilKey, daysBetween(current.startKey, returnDate)) : null;
    const expectedValid = !expectedReturn || (isDateKey(expectedReturn) && expectedReturn > todayKey && daysBetween(current.startKey, expectedReturn) <= MAX_LENGTH_DAYS);
    body = <>
      <div className="freeze-status">
        <p className="freeze-figure"><span className="summary-figure">{current.remainingDays ?? 0}</span><span>{current.remainingDays === 1 ? "dia guardado" : "dias guardados"}</span></p>
        <dl className="kv-list freeze-facts">
          <div><dt>Congelado desde</dt><dd>{formatDateKey(current.startKey)} · {relativeDay(current.startKey, todayKey)}</dd></div>
          <div><dt>Pago até</dt><dd>{current.paidUntilKey ? formatDateKey(current.paidUntilKey) : "—"}</dd></div>
          <div><dt>Previsão de volta</dt><dd>{current.expectedEndKey ? `${formatDateKey(current.expectedEndKey)} (descongela sozinho)` : "Sem data"}</dd></div>
          <div><dt>Próximo vencimento</dt><dd>{current.expectedEndKey && current.paidUntilKey ? formatDateKey(shiftDateKey(current.paidUntilKey, daysBetween(current.startKey, current.expectedEndKey))) : `Na volta: dia do retorno + ${days(current.remainingDays ?? 0)}`}</dd></div>
          {current.reason ? <div><dt>Motivo</dt><dd>{current.reason}</dd></div> : null}
          {current.canceledRecurrences.length ? <div><dt>Cobrança automática</dt><dd>Cancelada ao congelar ({current.canceledRecurrences.join(", ")})</dd></div> : null}
          <div><dt>Registrado por</dt><dd>{current.createdByName}</dd></div>
        </dl>
      </div>
      {!canManage ? <p className="field-hint">Só administradores, gerentes e operadores autorizados podem descongelar.</p>
        : mode === "resume" ? <div className="freeze-action-panel">
          <div className="form-field freeze-date-field">
            <label htmlFor={`${titleId}-return`}>Dia da volta</label>
            <input className="control" id={`${titleId}-return`} type="date" value={returnDate} min={current.startKey} max={todayKey} onChange={(event) => setReturnDate(event.target.value)} aria-describedby={`${titleId}-return-hint`} />
            <p className="field-hint" id={`${titleId}-return-hint`}>{resumedKey ? `O próximo vencimento passa a ser ${formatDateKey(resumedKey)}: o dia da volta mais ${days(current.remainingDays ?? 0)}.` : `Escolha um dia entre ${formatDateKey(current.startKey)} e hoje.`}</p>
          </div>
          <div className="btn-row">
            <button className="btn btn-secondary" type="button" onClick={() => setMode("idle")} disabled={pending} autoFocus>Voltar</button>
            <button className="btn btn-primary" type="button" disabled={pending || !resumeValid} aria-busy={pending} onClick={() => void run(async () => { const data = await send(studentId, "PATCH", { action: "resume", returnDate }); return `Plano descongelado. Próximo vencimento: ${String(data.nextBillingLabel ?? "")}.`; })}>{pending ? "Descongelando..." : "Confirmar volta"}</button>
          </div>
        </div>
        : mode === "edit-return" ? <div className="freeze-action-panel">
          <div className="form-field freeze-date-field">
            <label htmlFor={`${titleId}-expected`}>Previsão de volta</label>
            <input className="control" id={`${titleId}-expected`} type="date" value={expectedReturn} min={shiftDateKey(todayKey, 1)} max={shiftDateKey(current.startKey, MAX_LENGTH_DAYS)} onChange={(event) => setExpectedReturn(event.target.value)} aria-describedby={`${titleId}-expected-hint`} />
            <p className="field-hint" id={`${titleId}-expected-hint`}>{expectedReturn ? "Nesse dia o plano descongela sozinho." : "Sem data, o plano fica congelado até alguém descongelar."}</p>
          </div>
          <div className="btn-row">
            <button className="btn btn-secondary" type="button" onClick={() => setMode("idle")} disabled={pending} autoFocus>Voltar</button>
            {expectedReturn ? <button className="btn btn-secondary" type="button" onClick={() => setExpectedReturn("")} disabled={pending}>Tirar a data</button> : null}
            <button className="btn btn-primary" type="button" disabled={pending || !expectedValid} aria-busy={pending} onClick={() => void run(async () => { await send(studentId, "PATCH", { action: "update-return", expectedEndDate: expectedReturn || null }); return expectedReturn ? `Previsão de volta: ${formatDateKey(expectedReturn)}.` : "Previsão de volta removida."; })}>{pending ? "Salvando..." : "Salvar previsão"}</button>
          </div>
        </div>
        : <div className="btn-row">
          <button className="btn btn-primary" type="button" onClick={() => { setReturnDate(todayKey); setMode("resume"); setSuccess(""); setError(""); }}>Descongelar</button>
          <button className="btn btn-secondary" type="button" onClick={() => { setExpectedReturn(current.expectedEndKey ?? ""); setMode("edit-return"); setSuccess(""); setError(""); }}>Alterar previsão de volta</button>
        </div>}
    </>;
  } else if (current?.state === "scheduled") {
    const expectedValid = !expectedReturn || (isDateKey(expectedReturn) && expectedReturn > current.startKey && daysBetween(current.startKey, expectedReturn) <= MAX_LENGTH_DAYS);
    body = <>
      <div className="freeze-status">
        <p className="freeze-figure"><span className="summary-figure">{current.remainingDays ?? 0}</span><span>{current.remainingDays === 1 ? "dia será guardado" : "dias serão guardados"}</span></p>
        <dl className="kv-list freeze-facts">
          <div><dt>Começa em</dt><dd>{formatDateKey(current.startKey)} · {relativeDay(current.startKey, todayKey)}</dd></div>
          <div><dt>Pago até</dt><dd>{current.paidUntilKey ? formatDateKey(current.paidUntilKey) : "—"}</dd></div>
          <div><dt>Previsão de volta</dt><dd>{current.expectedEndKey ? `${formatDateKey(current.expectedEndKey)} (descongela sozinho)` : "Sem data"}</dd></div>
          {current.reason ? <div><dt>Motivo</dt><dd>{current.reason}</dd></div> : null}
          {current.canceledRecurrences.length ? <div><dt>Cobrança automática</dt><dd>Cancelada ao agendar ({current.canceledRecurrences.join(", ")})</dd></div> : null}
          <div><dt>Registrado por</dt><dd>{current.createdByName}</dd></div>
        </dl>
      </div>
      <p className="message" data-tone="neutral"><Icon name="info" /><span>Até o início, nada muda para {studentFirstName}. O congelamento começa sozinho no dia marcado.</span></p>
      {!canManage ? null
        : mode === "cancel" ? <div className="freeze-action-panel">
          <p className="freeze-confirm-text">Cancelar o congelamento agendado para {formatDateKey(current.startKey)}? O plano segue normalmente.</p>
          <div className="btn-row">
            <button className="btn btn-secondary" type="button" onClick={() => setMode("idle")} disabled={pending} autoFocus>Voltar</button>
            <button className="btn btn-danger-solid" type="button" disabled={pending} aria-busy={pending} onClick={() => void run(async () => { await send(studentId, "PATCH", { action: "cancel" }); return "Congelamento agendado cancelado."; })}>{pending ? "Cancelando..." : "Sim, cancelar"}</button>
          </div>
        </div>
        : mode === "edit-return" ? <div className="freeze-action-panel">
          <div className="form-field freeze-date-field">
            <label htmlFor={`${titleId}-expected`}>Previsão de volta</label>
            <input className="control" id={`${titleId}-expected`} type="date" value={expectedReturn} min={shiftDateKey(current.startKey, 1)} max={shiftDateKey(current.startKey, MAX_LENGTH_DAYS)} onChange={(event) => setExpectedReturn(event.target.value)} />
          </div>
          <div className="btn-row">
            <button className="btn btn-secondary" type="button" onClick={() => setMode("idle")} disabled={pending} autoFocus>Voltar</button>
            {expectedReturn ? <button className="btn btn-secondary" type="button" onClick={() => setExpectedReturn("")} disabled={pending}>Tirar a data</button> : null}
            <button className="btn btn-primary" type="button" disabled={pending || !expectedValid} aria-busy={pending} onClick={() => void run(async () => { await send(studentId, "PATCH", { action: "update-return", expectedEndDate: expectedReturn || null }); return expectedReturn ? `Previsão de volta: ${formatDateKey(expectedReturn)}.` : "Previsão de volta removida."; })}>{pending ? "Salvando..." : "Salvar previsão"}</button>
          </div>
        </div>
        : <div className="btn-row">
          <button className="btn btn-secondary" type="button" onClick={() => { setExpectedReturn(current.expectedEndKey ?? ""); setMode("edit-return"); setSuccess(""); setError(""); }}>Alterar previsão de volta</button>
          <button className="btn btn-danger" type="button" onClick={() => { setMode("cancel"); setSuccess(""); setError(""); }}>Cancelar agendamento</button>
        </div>}
    </>;
  } else if (blocker) {
    body = <p className="message" data-tone="neutral"><Icon name="info" /><span>Não dá para congelar agora. {blocker}</span></p>;
  } else {
    body = <div className="freeze-form">
      <div className="form-grid freeze-form-grid">
        <div className="form-field">
          <label htmlFor={`${titleId}-start`}>Início do congelamento</label>
          <input className="control" id={`${titleId}-start`} type="date" value={startDate} min={shiftDateKey(todayKey, -MAX_PAST_DAYS)} max={shiftDateKey(todayKey, MAX_FUTURE_DAYS)} onChange={(event) => { setStartDate(event.target.value); setMode("idle"); }} aria-invalid={!startValid} aria-describedby={`${titleId}-start-hint`} required />
          <p className="field-hint" id={`${titleId}-start-hint`}>{startValid ? "Pode ser hoje, uma data passada (até 60 dias) ou futura." : `Escolha uma data entre ${formatDateKey(shiftDateKey(todayKey, -MAX_PAST_DAYS))} e ${formatDateKey(shiftDateKey(todayKey, MAX_FUTURE_DAYS))}.`}</p>
        </div>
        <div className="form-field">
          <label htmlFor={`${titleId}-end`}>Previsão de volta <span className="optional-tag">opcional</span></label>
          <input className="control" id={`${titleId}-end`} type="date" value={endDate} min={startValid ? shiftDateKey(startDate, 1) : undefined} max={startValid ? shiftDateKey(startDate, MAX_LENGTH_DAYS) : undefined} onChange={(event) => { setEndDate(event.target.value); setMode("idle"); }} aria-invalid={!endValid} aria-describedby={`${titleId}-end-hint`} />
          <p className="field-hint" id={`${titleId}-end-hint`}>{endValid ? "Se souber, o plano descongela sozinho nesse dia." : "A volta precisa ser depois do início e em até 1 ano."}</p>
        </div>
        <div className="form-field">
          <label htmlFor={`${titleId}-reason`}>Motivo <span className="optional-tag">opcional</span></label>
          <input className="control" id={`${titleId}-reason`} type="text" value={reason} maxLength={200} placeholder="Ex.: lesão no joelho" onChange={(event) => setReason(event.target.value)} />
        </div>
      </div>

      <div className="freeze-preview" aria-live="polite">
        {remaining !== null && remaining >= 1 ? <>
          <p className="freeze-figure"><span className="summary-figure">{remaining}</span><span>{remaining === 1 ? "dia restante do plano" : "dias restantes do plano"}</span></p>
          <div className="freeze-preview-copy">
            <p>Pago até {formatDateKey(paidUntilKey!)}. {scheduled ? "A partir" : "Congelando a partir"} de {formatDateKey(startDate)}, {remaining === 1 ? "sobra 1 dia, que volta" : `sobram ${remaining} dias, que voltam`} a contar no retorno.</p>
            <p>{endDate && endValid ? `Com a volta em ${formatDateKey(endDate)}, o próximo vencimento passa a ser ${formatDateKey(shiftDateKey(paidUntilKey!, daysBetween(startDate, endDate)))}.` : "Sem data de volta, o próximo vencimento é definido quando alguém descongelar."}</p>
            {scheduled ? <p>O congelamento fica agendado e começa sozinho no dia marcado.</p> : null}
          </div>
        </> : remaining !== null ? <p className="message" data-tone="warning"><Icon name="alert" /><span>O plano está pago até {formatDateKey(paidUntilKey!)}. A partir de {formatDateKey(startDate)} não sobram dias para congelar.</span></p>
          : <p className="field-hint">Escolha o início para ver quantos dias restam do plano.</p>}
      </div>

      {pixAutomaticActive ? <p className="message" data-tone="warning"><Icon name="alert" /><span>O Pix Automático de {studentFirstName} será cancelado no Asaas para não haver débito durante o congelamento. Na volta, o aluno autoriza de novo pela área dele.</span></p> : null}
      {appmaxRecurrence ? <p className="message" data-tone="warning"><Icon name="alert" /><span>A cobrança automática {appmaxRecurrence === "CARD" ? "no cartão de crédito" : "via Pix"} de {studentFirstName} será cancelada na Appmax para não haver débito durante o congelamento. Na volta, o aluno paga de novo pela área dele.</span></p> : null}
      {!canManage ? <p className="field-hint">Só administradores, gerentes e operadores autorizados podem congelar planos.</p>
        : mode === "confirm" && canSubmit ? <div className="freeze-action-panel">
          <p className="freeze-confirm-text">Congelar o plano de {studentFirstName} a partir de {formatDateKey(startDate)}? {days(remaining!)} {remaining === 1 ? "fica guardado" : "ficam guardados"}. As cobranças e os lembretes param até a volta.</p>
          <div className="btn-row">
            <button className="btn btn-secondary" type="button" onClick={() => setMode("idle")} disabled={pending} autoFocus>Voltar</button>
            <button className="btn btn-primary" type="button" disabled={pending} aria-busy={pending} onClick={() => void run(async () => { const data = await send(studentId, "POST", { startDate, expectedEndDate: endDate || null, reason }); setEndDate(""); setReason(""); return data.state === "scheduled" ? `Congelamento agendado para ${formatDateKey(startDate)}.` : data.state === "ended" ? "Congelamento registrado e já encerrado na data de volta." : `Plano congelado. ${days(Number(data.remainingDays ?? remaining))} guardados.`; })}>{pending ? "Congelando..." : scheduled ? "Sim, agendar" : "Sim, congelar"}</button>
          </div>
        </div>
        : <div className="btn-row"><button className="btn btn-primary" type="button" disabled={!canSubmit} onClick={() => { setMode("confirm"); setSuccess(""); setError(""); }}><Icon name="pause" />{scheduled ? "Agendar congelamento" : "Congelar plano"}</button></div>}
    </div>;
  }

  return <section className="section-block plan-freeze" aria-labelledby={titleId}>
    <div className="section-head">
      <div><h2 className="section-title" id={titleId}>Congelamento do plano</h2><p className="section-lead">Pausa o plano quando o aluno não pode treinar, por lesão ou outra intercorrência. Os dias que faltavam voltam a contar no retorno.</p></div>
      {pill}
    </div>
    {body}
    <Feedback success={success} error={error} />
    <FreezeHistory entries={history} />
  </section>;
}
