"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { Feedback } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icon";
import { Sheet } from "@/components/ui/sheet";
import { StatusPill, toneForLabel } from "@/components/ui/status-pill";
import { formatCurrency, paymentMethodLabel } from "@/lib/format";
import { formatDateKey, isDateKey } from "@/lib/maceio-date";
import { centsToInput, installmentValuesCents, parseMoneyToCents, paymentRefundSummary, REFUND_REASON_MAX, refundForKeptInstallments } from "@/lib/payment-refund-rules";

export type StudentPaymentRefund = { id: string; amountCents: number; refundedOnKey: string; reason: string | null; createdByName: string };
export type StudentPaymentRow = {
  id: string;
  paidKey: string;
  method: string;
  amountCents: number;
  installmentCount: number;
  status: string;
  providerName: string;
  refunds: StudentPaymentRefund[];
};

type Props = {
  studentId: string;
  studentName: string;
  studentFirstName: string;
  studentActive: boolean;
  canRefund: boolean;
  todayKey: string;
  payments: StudentPaymentRow[];
};

function paidWith(payment: StudentPaymentRow) {
  return payment.installmentCount > 1 ? `${paymentMethodLabel(payment.method)} em ${payment.installmentCount}x` : paymentMethodLabel(payment.method);
}

// Estornos registrados de um pagamento, com "Desfazer" para quem pode registrar.
function RefundLines({ studentId, payment, canRefund, onChanged }: { studentId: string; payment: StudentPaymentRow; canRefund: boolean; onChanged: (message: string) => void }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const summary = paymentRefundSummary(payment);
  const gatewayRefunded = payment.status === "REFUNDED";
  if (!payment.refunds.length && !gatewayRefunded) return null;

  async function undo(refundId: string) {
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/students/${encodeURIComponent(studentId)}/refunds?refundId=${encodeURIComponent(refundId)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "Não foi possível desfazer o registro.");
        return;
      }
      setConfirming(null);
      onChanged("Registro de estorno desfeito. O valor voltou a contar nas entradas.");
      router.refresh();
    } catch {
      setError("Não foi possível conectar ao servidor.");
    } finally {
      setPending(false);
    }
  }

  return <div className="refund-lines">
    {payment.refunds.map((refund) => <div className="refund-line" key={refund.id}>
      <p className="refund-line-copy">
        <strong>Estorno de {formatCurrency(refund.amountCents)}</strong>
        <span>{formatDateKey(refund.refundedOnKey)}{refund.reason ? ` · ${refund.reason}` : ""} · por {refund.createdByName}</span>
      </p>
      {canRefund ? confirming === refund.id ? <div className="refund-undo">
        <p>Desfazer este registro? O valor volta a contar nas entradas. O plano e o acesso não mudam, e nada é feito no {payment.providerName}.</p>
        <div className="btn-row">
          <button className="btn btn-secondary" type="button" onClick={() => setConfirming(null)} disabled={pending} autoFocus>Voltar</button>
          <button className="btn btn-danger-solid" type="button" onClick={() => void undo(refund.id)} disabled={pending} aria-busy={pending}>{pending ? "Desfazendo..." : "Desfazer registro"}</button>
        </div>
      </div> : <button className="btn btn-quiet refund-undo-trigger" type="button" onClick={() => { setConfirming(refund.id); setError(""); }} aria-label={`Desfazer registro do estorno de ${formatCurrency(refund.amountCents)}`}>Desfazer</button> : null}
    </div>)}
    {payment.refunds.length ? <p className="refund-kept">Fica com a Pace Lab: <strong>{formatCurrency(summary.keptCents)}</strong> de {formatCurrency(payment.amountCents)}.</p> : null}
    {gatewayRefunded && summary.refundableCents > 0 ? <p className="message" data-tone="neutral"><Icon name="info" /><span>{payment.refunds.length
      ? `O ${payment.providerName} marcou este pagamento como estornado. Se o restante também foi devolvido, registre a diferença.`
      : `Estornado no ${payment.providerName}, por isso está fora das entradas. Se o estorno foi só de uma parte, registre o valor: o que ficou volta a contar no mês do pagamento.`}</span></p> : null}
    <Feedback error={error} />
  </div>;
}

export function StudentPayments({ studentId, studentName, studentFirstName, studentActive, canRefund, todayKey, payments }: Props) {
  const [refunding, setRefunding] = useState<StudentPaymentRow | null>(null);
  const [success, setSuccess] = useState("");

  const actionFor = (payment: StudentPaymentRow) => canRefund && paymentRefundSummary(payment).refundableCents > 0
    ? <button className="btn btn-secondary refund-trigger" type="button" onClick={() => { setSuccess(""); setRefunding(payment); }} aria-label={`Registrar estorno do pagamento de ${formatDateKey(payment.paidKey)}, ${formatCurrency(payment.amountCents)}`}>Registrar estorno</button>
    : null;

  return <section className="section-block student-payments" aria-labelledby="profile-payments">
    <div className="section-head"><div>
      <h2 className="section-title" id="profile-payments">Pagamentos confirmados</h2>
      <p className="section-lead">{payments.length} {payments.length === 1 ? "lançamento encontrado" : "lançamentos encontrados"}.{canRefund && payments.length ? " Estorno feito no Asaas ou na Appmax? Registre aqui para o financeiro contar certo." : ""}</p>
    </div></div>
    <Feedback success={success} />
    {payments.length ? <>
      <div className="data-table-wrap profile-payments-table">
        <table className="data-table">
          <caption className="visually-hidden">Pagamentos confirmados de {studentName}</caption>
          <thead><tr><th scope="col">Data</th><th scope="col">Método</th><th scope="col" className="num">Valor</th><th scope="col">Situação</th>{canRefund ? <th scope="col"><span className="visually-hidden">Ações</span></th> : null}</tr></thead>
          {payments.map((payment) => {
            const summary = paymentRefundSummary(payment);
            const lines = <RefundLines studentId={studentId} payment={payment} canRefund={canRefund} onChanged={setSuccess} />;
            const hasLines = payment.refunds.length > 0 || payment.status === "REFUNDED";
            return <tbody key={payment.id} className="payment-group">
              <tr>
                <td>{formatDateKey(payment.paidKey)}</td>
                <td>{paidWith(payment)}</td>
                <td className="num">{formatCurrency(payment.amountCents)}{summary.refundedCents ? <span className="cell-secondary refund-amount">−{formatCurrency(summary.refundedCents)} estornado</span> : null}</td>
                <td><StatusPill tone={toneForLabel(summary.label)}>{summary.label}</StatusPill></td>
                {canRefund ? <td className="refund-action-cell">{actionFor(payment)}</td> : null}
              </tr>
              {hasLines ? <tr className="refund-subrow"><td colSpan={canRefund ? 5 : 4}>{lines}</td></tr> : null}
            </tbody>;
          })}
        </table>
      </div>
      <ul className="data-rows profile-payments-rows" aria-label={`Pagamentos confirmados de ${studentName}`}>
        {payments.map((payment) => {
          const summary = paymentRefundSummary(payment);
          const action = actionFor(payment);
          return <li key={payment.id} className="payment-row">
            <span className="row-title">{formatCurrency(payment.amountCents)}</span>
            <StatusPill tone={toneForLabel(summary.label)}>{summary.label}</StatusPill>
            <span className="row-meta"><span>{formatDateKey(payment.paidKey)}</span><span>{paidWith(payment)}</span>{summary.refundedCents ? <span className="refund-amount">−{formatCurrency(summary.refundedCents)} estornado</span> : null}</span>
            <div className="payment-row-extra">
              <RefundLines studentId={studentId} payment={payment} canRefund={canRefund} onChanged={setSuccess} />
              {action}
            </div>
          </li>;
        })}
      </ul>
    </> : <div className="state-empty"><strong>Nenhum pagamento confirmado.</strong><p>Os pagamentos confirmados deste aluno aparecem nesta lista.</p></div>}
    {refunding ? <Sheet open onClose={() => setRefunding(null)} title="Registrar estorno" closeLabel="Fechar registro de estorno" className="sheet-wide">
      <RefundForm studentId={studentId} studentFirstName={studentFirstName} studentActive={studentActive} todayKey={todayKey} payment={refunding} onDone={(message) => { setRefunding(null); setSuccess(message); }} />
    </Sheet> : null}
  </section>;
}

function RefundForm({ studentId, studentFirstName, studentActive, todayKey, payment, onDone }: { studentId: string; studentFirstName: string; studentActive: boolean; todayKey: string; payment: StudentPaymentRow; onDone: (message: string) => void }) {
  const router = useRouter();
  const summary = paymentRefundSummary(payment);
  const maxCents = summary.refundableCents;
  // As parcelas só ajudam no primeiro registro de um pagamento parcelado.
  const showInstallments = payment.installmentCount > 1 && payment.refunds.length === 0;
  const installmentValues = installmentValuesCents(payment.amountCents, payment.installmentCount);
  const [kept, setKept] = useState("");
  const [amount, setAmount] = useState("");
  const [refundedOn, setRefundedOn] = useState(todayKey);
  const [reason, setReason] = useState("");
  const [plan, setPlan] = useState<"end" | "keep" | "">("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const idPrefix = `refund-${payment.id}`;

  const keptCount = kept === "" ? null : Number(kept);
  const keptValid = keptCount === null || (Number.isInteger(keptCount) && keptCount >= 0 && keptCount < payment.installmentCount);
  const cents = parseMoneyToCents(amount);
  const amountProblem = !amount.trim() ? null : cents === null || cents < 1 ? "Valor inválido. Use o formato 1.350,00." : cents > maxCents ? `Passa do que dá para estornar: o máximo é ${formatCurrency(maxCents)}.` : null;
  const dateValid = isDateKey(refundedOn) && refundedOn >= payment.paidKey && refundedOn <= todayKey;
  const planValid = !studentActive || plan !== "";
  const canSubmit = cents !== null && !amountProblem && dateValid && planValid && keptValid && !saving;

  function changeKept(value: string) {
    setKept(value);
    const count = Number(value);
    if (value !== "" && Number.isInteger(count) && count >= 0 && count < payment.installmentCount) {
      setAmount(centsToInput(refundForKeptInstallments(payment.amountCents, payment.installmentCount, count)));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || cents === null) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/students/${encodeURIComponent(studentId)}/refunds`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentId: payment.id, amountCents: cents, refundedOn, reason, plan: studentActive ? plan : "keep" }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "Não foi possível registrar o estorno.");
        return;
      }
      router.refresh();
      onDone(`Estorno de ${formatCurrency(cents)} registrado. ${data.planEnded ? `O plano de ${studentFirstName} foi encerrado e o acesso suspenso.` : studentActive ? "O plano segue como está." : ""}`.trim());
    } catch {
      setError("Não foi possível conectar ao servidor.");
    } finally {
      setSaving(false);
    }
  }

  const keptAfter = cents !== null && !amountProblem ? summary.keptCents - cents : null;

  return <form className="sheet-form refund-form" onSubmit={submit} noValidate>
    <dl className="kv-list refund-context">
      <div><dt>Pagamento</dt><dd>{formatDateKey(payment.paidKey)} · {paidWith(payment)}{payment.installmentCount > 1 ? ` de ${formatCurrency(installmentValues[installmentValues.length - 1])}` : ""}</dd></div>
      <div><dt>Valor pago</dt><dd>{formatCurrency(payment.amountCents)}</dd></div>
      {summary.refundedCents ? <div><dt>Já estornado</dt><dd>{formatCurrency(summary.refundedCents)}</dd></div> : null}
    </dl>
    <p className="message" data-tone="neutral"><Icon name="info" /><span>Isto só registra na gestão um estorno já feito no {payment.providerName}. Nenhum valor é estornado de novo.</span></p>

    {showInstallments ? <div className="form-field refund-kept-field">
      <label htmlFor={`${idPrefix}-kept`}>Parcelas que ficam <span className="optional-tag">opcional</span></label>
      <input className="control" id={`${idPrefix}-kept`} type="number" inputMode="numeric" min={0} max={payment.installmentCount - 1} step={1} value={kept} onChange={(event) => changeKept(event.target.value)} aria-invalid={!keptValid} aria-describedby={`${idPrefix}-kept-hint`} data-autofocus />
      <p className="field-hint" id={`${idPrefix}-kept-hint`}>{keptValid && keptCount !== null
        ? `${keptCount} de ${payment.installmentCount} parcelas ficam com a Pace Lab. As outras ${payment.installmentCount - keptCount} viram o valor do estorno abaixo.`
        : keptValid ? "As já cobradas, que não serão devolvidas. O valor do estorno é calculado com as outras." : `Use um número de 0 a ${payment.installmentCount - 1}.`}</p>
    </div> : null}

    <div className="form-grid refund-form-grid">
      <div className="form-field">
        <label htmlFor={`${idPrefix}-amount`}>Valor estornado (R$)</label>
        <input className="control" id={`${idPrefix}-amount`} inputMode="decimal" autoComplete="off" placeholder="0,00" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={Boolean(amountProblem)} aria-describedby={`${idPrefix}-amount-hint`} required {...(showInstallments ? {} : { "data-autofocus": true })} />
        <p className="field-hint" id={`${idPrefix}-amount-hint`} data-tone={amountProblem ? "danger" : undefined}>{amountProblem ?? `Confira com o valor do estorno no ${payment.providerName}. Máximo: ${formatCurrency(maxCents)}.`}</p>
      </div>
      <div className="form-field">
        <label htmlFor={`${idPrefix}-date`}>Data do estorno</label>
        <input className="control" id={`${idPrefix}-date`} type="date" min={payment.paidKey} max={todayKey} value={refundedOn} onChange={(event) => setRefundedOn(event.target.value)} aria-invalid={!dateValid} aria-describedby={`${idPrefix}-date-hint`} required />
        <p className="field-hint" id={`${idPrefix}-date-hint`}>{dateValid ? "O estorno sai das entradas do mês desta data." : `Escolha um dia entre ${formatDateKey(payment.paidKey)} e hoje.`}</p>
      </div>
    </div>

    <div className="form-field">
      <label htmlFor={`${idPrefix}-reason`}>Motivo <span className="optional-tag">opcional</span></label>
      <input className="control" id={`${idPrefix}-reason`} maxLength={REFUND_REASON_MAX} placeholder="Ex.: desistência depois de 3 meses" value={reason} onChange={(event) => setReason(event.target.value)} />
    </div>

    {studentActive ? <fieldset className="choice-set refund-plan">
      <legend><span className="refund-plan-title">E o plano de {studentFirstName}?</span></legend>
      <div className="choice-cards">
        <label className="choice-card"><input type="radio" name={`${idPrefix}-plan`} value="end" checked={plan === "end"} onChange={() => setPlan("end")} required /><span className="choice-card-copy"><strong>Encerrar o plano</strong><small>As cobranças param, o acesso à assessoria é suspenso e o plano sai da receita contratada. O histórico fica guardado.</small></span></label>
        <label className="choice-card"><input type="radio" name={`${idPrefix}-plan`} value="keep" checked={plan === "keep"} onChange={() => setPlan("keep")} /><span className="choice-card-copy"><strong>Manter o plano</strong><small>Nada muda no plano nem no acesso. Para quando o estorno foi só um acerto de valor.</small></span></label>
      </div>
    </fieldset> : <p className="field-hint">A conta de {studentFirstName} já está inativa: o plano não muda.</p>}

    <div className="refund-preview" aria-live="polite">
      {keptAfter !== null ? <p>Fica com a Pace Lab: <strong>{formatCurrency(keptAfter)}</strong> de {formatCurrency(payment.amountCents)}. O pagamento continua no mês em que foi pago e o estorno sai das entradas de {formatMonthOfKey(refundedOn)}.</p>
        : <p>Informe o valor{showInstallments ? " ou as parcelas que ficam" : ""} para ver quanto fica com a Pace Lab.</p>}
    </div>

    <Feedback error={error} />
    <button className="btn btn-primary btn-block" type="submit" disabled={!canSubmit} aria-busy={saving}>{saving ? "Registrando..." : cents !== null && !amountProblem ? `Registrar estorno de ${formatCurrency(cents)}` : "Registrar estorno"}</button>
    {!planValid && cents !== null && !amountProblem ? <p className="field-hint refund-submit-hint">Escolha o que acontece com o plano para registrar.</p> : null}
  </form>;
}

function formatMonthOfKey(key: string) {
  if (!isDateKey(key)) return "o mês escolhido";
  return new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${key.slice(0, 7)}-15T12:00:00.000Z`));
}
