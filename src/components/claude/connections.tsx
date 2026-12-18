"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Feedback } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icon";
import { Sheet } from "@/components/ui/sheet";

export function ClaudeConnectorUrl({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      input.current?.select();
      document.execCommand("copy");
    }
    setCopied(true);
  }

  return <div className="form-field claude-url">
    <label htmlFor="claude-connector-url">Endereço do conector</label>
    <div className="control-group">
      <input className="control" id="claude-connector-url" readOnly value={url} onFocus={(event) => event.target.select()} ref={input} spellCheck={false} />
      <button className="btn btn-secondary" type="button" onClick={() => void copy()}><Icon name={copied ? "check" : "copy"} />{copied ? "Copiado" : "Copiar"}</button>
    </div>
    <span className="visually-hidden" aria-live="polite">{copied ? "Endereço copiado." : ""}</span>
  </div>;
}

type Grant = { id: string; app: string; person: string; personId: string; connectedAt: string; lastUsedAt: string | null };

export function ClaudeGrants({ grants, showPerson, currentUserId }: { grants: Grant[]; showPerson: boolean; currentUserId: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<Grant | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function revoke(grant: Grant) {
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/claude/conexoes/${encodeURIComponent(grant.id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "Não foi possível desconectar.");
        return;
      }
      setConfirming(null);
      setMessage(`${grant.app} desconectado${grant.personId === currentUserId ? "" : ` da conta de ${grant.person}`}.`);
      router.refresh();
    } catch {
      setError("Não foi possível conectar ao servidor.");
    } finally {
      setPending(false);
    }
  }

  const whose = (grant: Grant) => grant.personId === currentUserId ? "Você" : grant.person;
  const action = (grant: Grant) => <button className="btn btn-quiet" type="button" onClick={() => { setError(""); setMessage(""); setConfirming(grant); }} aria-haspopup="dialog">Desconectar<span className="visually-hidden"> {grant.app} de {grant.person}</span></button>;

  return <>
    <Feedback success={message} error={!confirming ? error : ""} />
    {grants.length ? <>
      <div className="data-table-wrap responsive-table">
        <table className="data-table">
          <caption className="visually-hidden">Claude conectados à gestão</caption>
          <thead><tr>{showPerson ? <th scope="col">Pessoa</th> : null}<th scope="col">Aplicativo</th><th scope="col">Conectado em</th><th scope="col">Último uso</th><th scope="col"><span className="visually-hidden">Ações</span></th></tr></thead>
          <tbody>{grants.map((grant) => <tr key={grant.id}>
            {showPerson ? <td><span className="cell-primary">{whose(grant)}</span></td> : null}
            <td>{grant.app}</td>
            <td>{grant.connectedAt}</td>
            <td>{grant.lastUsedAt ?? "Ainda não usou"}</td>
            <td className="num">{action(grant)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <ul className="data-rows responsive-rows" aria-label="Claude conectados à gestão">
        {grants.map((grant) => <li key={grant.id}>
          <span className="row-title">{showPerson ? `${whose(grant)} · ${grant.app}` : grant.app}</span>
          {action(grant)}
          <span className="row-meta"><span>Conectado em {grant.connectedAt}</span><span>{grant.lastUsedAt ? `Último uso ${grant.lastUsedAt}` : "Ainda não usou"}</span></span>
        </li>)}
      </ul>
    </> : <div className="state-empty"><strong>{showPerson ? "Ninguém conectou o Claude ainda." : "Seu Claude ainda não está conectado."}</strong><p>Siga os passos acima. A conexão aparece aqui assim que você permitir o acesso.</p></div>}

    {confirming ? <Sheet open onClose={() => setConfirming(null)} title="Desconectar o Claude?">
      <p className="section-lead sheet-lead">{confirming.personId === currentUserId ? `O ${confirming.app} perde o acesso à gestão na hora.` : `O ${confirming.app} de ${confirming.person} perde o acesso à gestão na hora.`} Para voltar, é só conectar de novo pelo Claude.</p>
      <Feedback error={error} />
      <div className="btn-row btn-row-split sheet-actions">
        <button className="btn btn-quiet" type="button" onClick={() => setConfirming(null)}>Cancelar</button>
        <button className="btn btn-danger-solid" type="button" onClick={() => void revoke(confirming)} disabled={pending} aria-busy={pending}>{pending ? "Desconectando..." : "Desconectar"}</button>
      </div>
    </Sheet> : null}
  </>;
}
