"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Feedback } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { formatCpfInput, formatCurrency, formatPhoneInput } from "@/lib/format";
import { compareServices } from "@/lib/plan-copy";

export type SignupPlanOption = {
  id: string; title: string; service: string; serviceDescription: string; label: string; periodOrder: number;
  priceCents: number; isCourtesy: boolean; price: string; per: string | null; detail: string; isFeatured: boolean;
};
type Step = "service" | "plan" | "data";

// Cadastro feito pela própria pessoa (QR de evento ou link de indicação), em
// etapas: modalidade, plano e dados. Com lockedCoupon, o cupom vem do link e
// não pode ser trocado.
export function SelfSignupForm({ endpoint, plans, lockedCoupon = null }: { endpoint: string; plans: SignupPlanOption[]; lockedCoupon?: string | null }) {
  const router = useRouter();
  const services = useMemo(() => {
    const groups = new Map<string, SignupPlanOption[]>();
    for (const plan of plans) groups.set(plan.service, [...(groups.get(plan.service) ?? []), plan]);
    return [...groups.entries()].sort(([a], [b]) => compareServices(a, b)).map(([name, items]) => {
      const sorted = [...items].sort((a, b) => a.periodOrder - b.periodOrder || a.priceCents - b.priceCents);
      const paid = sorted.filter((plan) => !plan.isCourtesy);
      return { name, description: sorted[0].serviceDescription, plans: sorted, fromCents: paid.length ? Math.min(...paid.map((plan) => plan.priceCents)) : null };
    });
  }, [plans]);
  // Uma modalidade só: a primeira etapa some.
  const single = services.length === 1;
  const steps: { id: Step; label: string }[] = single ? [{ id: "plan", label: "Plano" }, { id: "data", label: "Seus dados" }] : [{ id: "service", label: "Modalidade" }, { id: "plan", label: "Plano" }, { id: "data", label: "Seus dados" }];
  const defaultPlan = (name: string) => { const group = services.find((service) => service.name === name); return (group?.plans.find((plan) => plan.isFeatured) ?? group?.plans[0])?.id ?? ""; };

  const [step, setStep] = useState<Step>(single ? "plan" : "service");
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  const [service, setService] = useState(single ? services[0]?.name ?? "" : "");
  const [planId, setPlanId] = useState(single ? defaultPlan(services[0]?.name ?? "") : "");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [cpf, setCpf] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const [password, setPassword] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  // Ao trocar de etapa, o foco vai para o título dela (leitor de tela e teclado acompanham).
  useEffect(() => { if (moved.current) heading.current?.focus(); }, [step]);

  const group = services.find((item) => item.name === service);
  const plan = plans.find((item) => item.id === planId);
  const stepIndex = steps.findIndex((item) => item.id === step);

  function go(next: Step) {
    const nextIndex = steps.findIndex((item) => item.id === next);
    setDirection(nextIndex < stepIndex ? "back" : "forward");
    moved.current = true;
    setError("");
    setStep(next);
  }
  function chooseService(name: string) {
    if (name !== service || !planId) setPlanId(defaultPlan(name));
    setService(name);
    go("plan");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!planId) { setError("Escolha um plano para continuar."); return; }
    setLoading(true);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planId, name, email, phone, cpf, birthDate, password, ...(lockedCoupon ? {} : { couponCode }) }) });
      const data = await response.json();
      if (!response.ok) { setError(data.error ?? "Não foi possível continuar."); return; }
      // O plano já foi escolhido aqui: a área do aluno abre direto no pagamento.
      router.replace("/aluno?etapa=pagamento");
    } catch {
      setError("Não foi possível conectar ao servidor.");
    } finally {
      setLoading(false);
    }
  }

  return <div className="signup-flow">
    <ol className="stepper" aria-label="Etapas do cadastro">
      {steps.map((item, index) => {
        const state = index === stepIndex ? "current" : index < stepIndex ? "done" : "todo";
        return <li className="stepper-item" data-state={state} key={item.id} aria-current={state === "current" ? "step" : undefined}>
          {state === "done" ? <button type="button" onClick={() => go(item.id)}><span className="stepper-index"><Icon name="check" className="icon-sm" /></span>{item.label}</button> : <span><span className="stepper-index">{index + 1}</span>{item.label}</span>}
        </li>;
      })}
    </ol>

    {step === "service" ? <section className="signup-step" data-direction={direction} key="service" aria-labelledby="signup-step-title">
      <div className="section-head"><div><h2 className="section-title" id="signup-step-title" ref={heading} tabIndex={-1}>O que você quer praticar?</h2><p className="section-lead">Escolha a modalidade. Em seguida, o plano.</p></div></div>
      <ul className="signup-services">
        {services.map((item) => <li key={item.name}>
          <button className="signup-service" type="button" onClick={() => chooseService(item.name)} aria-current={item.name === service || undefined}>
            <span className="signup-service-copy"><strong>{item.name}</strong><span>{item.description}</span></span>
            <span className="signup-service-from">{item.fromCents === null ? <b>Cortesia</b> : <><small>a partir de</small><b>{formatCurrency(item.fromCents)}</b><small>por mês</small></>}</span>
            <Icon name="chevronRight" />
          </button>
        </li>)}
      </ul>
    </section> : null}

    {step === "plan" && group ? <section className="signup-step" data-direction={direction} key="plan" aria-labelledby="signup-step-title">
      <div className="section-head"><div><h2 className="section-title" id="signup-step-title" ref={heading} tabIndex={-1}>{single ? "Escolha seu plano" : group.name}</h2><p className="section-lead">{single ? group.description : "Escolha por quanto tempo você quer treinar."}</p></div></div>
      <fieldset className="choice-set">
        <legend className="visually-hidden">Planos de {group.name}</legend>
        <div className="choice-cards signup-plans">
          {group.plans.map((item) => <label className="choice-card signup-plan" key={item.id}>
            <input type="radio" name="signup-plan" value={item.id} checked={planId === item.id} onChange={() => setPlanId(item.id)} />
            <span className="signup-plan-copy">
              <strong>{item.label}{item.isFeatured ? <StatusPill tone="info">Mais escolhido</StatusPill> : null}</strong>
              <small>{item.detail}</small>
            </span>
            <span className="signup-plan-price"><b>{item.price}</b>{item.per ? <small>{item.per}</small> : null}</span>
          </label>)}
        </div>
      </fieldset>
      <div className="btn-row btn-row-split signup-actions">
        {single ? <span /> : <button className="btn btn-quiet" type="button" onClick={() => go("service")}><Icon name="arrowLeft" />Modalidades</button>}
        <button className="btn btn-primary" type="button" onClick={() => go("data")} disabled={!planId}>Continuar<Icon name="arrowRight" /></button>
      </div>
    </section> : null}

    {step === "data" && plan ? <section className="signup-step" data-direction={direction} key="data" aria-labelledby="signup-step-title">
      <div className="section-head"><div><h2 className="section-title" id="signup-step-title" ref={heading} tabIndex={-1}>Seus dados</h2><p className="section-lead">Crie seu acesso para seguir para o pagamento.</p></div></div>
      <div className="signup-choice">
        <span className="signup-choice-copy"><small>Plano escolhido</small><strong>{plan.title}</strong><span>{plan.price}{plan.per ? ` ${plan.per}` : ""}{plan.detail && plan.per ? ` · ${plan.detail}` : ""}</span></span>
        <button className="btn btn-quiet" type="button" onClick={() => go("plan")}>Trocar</button>
      </div>
      <form className="access-form signup-fields" onSubmit={submit}>
        <div className="form-field"><label htmlFor="card-name">Nome completo</label><input className="control" id="card-name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" required /></div>
        <div className="form-grid"><div className="form-field"><label htmlFor="card-phone">Telefone</label><input className="control" id="card-phone" value={phone} onChange={(event) => setPhone(formatPhoneInput(event.target.value))} autoComplete="tel" inputMode="tel" maxLength={15} required /></div><div className="form-field"><label htmlFor="card-cpf">CPF</label><input className="control" id="card-cpf" value={cpf} onChange={(event) => setCpf(formatCpfInput(event.target.value))} inputMode="numeric" maxLength={14} required /></div></div>
        <div className="form-field"><label htmlFor="card-birth-date">Data de nascimento <span className="optional-tag">opcional</span></label><input className="control" id="card-birth-date" type="date" value={birthDate} onChange={(event) => setBirthDate(event.target.value)} /></div>
        <div className="form-field"><label htmlFor="card-email">E-mail</label><input className="control" id="card-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" required /></div>
        <div className="form-field"><label htmlFor="card-password">Crie uma senha</label><input className="control" id="card-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={8} required aria-describedby="card-password-hint" /><p className="field-hint" id="card-password-hint">Mínimo de 8 caracteres.</p></div>
        {lockedCoupon ? null : <div className="form-field"><label htmlFor="card-coupon">Cupom <span className="optional-tag">opcional</span></label><input className="control coupon-input" id="card-coupon" value={couponCode} onChange={(event) => setCouponCode(event.target.value.toUpperCase().replace(/\s+/g, ""))} maxLength={20} autoCapitalize="characters" autoComplete="off" spellCheck={false} placeholder="Ex.: PACELAB10" /></div>}
        <Feedback error={error} />
        <button className="btn btn-primary btn-block" type="submit" disabled={loading} aria-busy={loading}>{loading ? "Aguarde..." : "Criar acesso e continuar"}</button>
      </form>
    </section> : null}
  </div>;
}
