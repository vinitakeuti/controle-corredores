import { randomBytes } from "node:crypto";

// Agendador dos lembretes de cobrança ("vence amanhã" e "mensalidade em atraso").
// Roda junto do servidor: a cada hora, das 09h às 20h de Maceió, chama a rota protegida
// /api/cron/email-reminders. A rota registra cada aviso por aluno e vencimento,
// então repetir a chamada não duplica e-mails e uma falha é tentada de novo na hora seguinte.
// A mesma chamada inicia os congelamentos agendados e encerra os que chegaram à data de volta.
// Para desligar: EMAIL_REMINDERS_AUTOMATIC=false (desliga também a parte dos congelamentos).

const HOUR_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const FIRST_HOUR = 9;
const LAST_HOUR = 20;

function hourInMaceio(date = new Date()) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Maceio", hour: "2-digit", hourCycle: "h23" }).format(date));
}

/**
 * Garante um segredo para a rota (usa EMAIL_CRON_SECRET quando existe, senão gera um só para
 * esta execução) e devolve a função que liga o agendador. Chame antes de iniciar o servidor,
 * para que ele receba o mesmo segredo pelo ambiente.
 */
export function prepareBillingReminderScheduler(env = process.env) {
  if (env.EMAIL_REMINDERS_AUTOMATIC?.trim().toLowerCase() === "false") {
    console.log("[lembretes] verificação automática desligada (EMAIL_REMINDERS_AUTOMATIC=false).");
    return () => undefined;
  }
  const secret = env.EMAIL_CRON_SECRET?.trim() || randomBytes(32).toString("hex");
  env.EMAIL_CRON_SECRET = secret;

  return function start(port = env.PORT || "3000") {
    let running = false;
    async function tick() {
      const hour = hourInMaceio();
      if (running || hour < FIRST_HOUR || hour > LAST_HOUR) return;
      running = true;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/cron/email-reminders`, {
          headers: { authorization: `Bearer ${secret}`, "x-pacelab-trigger": "automatic" },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) console.error(`[lembretes] verificação falhou (${response.status}): ${body.error ?? "sem detalhes"}`);
        else if (body.sent || body.failed) console.log(`[lembretes] ${body.dueTomorrow?.sent ?? 0} de vencimento e ${body.overdue?.sent ?? 0} de atraso enviados, ${body.failed ?? 0} com falha.`);
      } catch (error) {
        console.error("[lembretes] não foi possível chamar a verificação:", error instanceof Error ? error.message : error);
      } finally {
        running = false;
      }
    }
    setTimeout(tick, FIRST_RUN_DELAY_MS).unref();
    setInterval(tick, HOUR_MS).unref();
    console.log("[lembretes] verificação automática ligada: a cada hora, das 09h às 20h (Maceió).");
  };
}
