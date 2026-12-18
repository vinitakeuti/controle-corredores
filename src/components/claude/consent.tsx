"use client";

import { useState } from "react";
import { Feedback } from "@/components/ui/feedback";

/**
 * Permitir ou recusar. A decisão vai por fetch e a tela navega até o endereço de volta ao Claude: um formulário que
 * redirecionasse para outro domínio seria bloqueado pela política de segurança da gestão (form-action 'self').
 */
export function ClaudeConsent({ request }: { request: Record<string, string> }) {
  const [pending, setPending] = useState<"permitir" | "recusar" | null>(null);
  const [error, setError] = useState("");

  async function decide(decisao: "permitir" | "recusar") {
    setPending(decisao);
    setError("");
    try {
      const response = await fetch("/api/oauth/autorizar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...request, decisao }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || typeof data.redirectTo !== "string") {
        setError(typeof data.error === "string" ? data.error : "Não foi possível concluir. Tente de novo pelo Claude.");
        setPending(null);
        return;
      }
      window.location.assign(data.redirectTo);
    } catch {
      setError("Não foi possível conectar. Tente novamente.");
      setPending(null);
    }
  }

  return <div className="consent-actions">
    <Feedback error={error} />
    <div className="btn-row btn-row-split">
      <button className="btn btn-quiet" type="button" onClick={() => void decide("recusar")} disabled={pending !== null} aria-busy={pending === "recusar"}>{pending === "recusar" ? "Recusando..." : "Recusar"}</button>
      <button className="btn btn-primary" type="button" onClick={() => void decide("permitir")} disabled={pending !== null} aria-busy={pending === "permitir"}>{pending === "permitir" ? "Conectando..." : "Permitir acesso"}</button>
    </div>
  </div>;
}
