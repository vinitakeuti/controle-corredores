import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { runBillingReminderTask } from "@/lib/billing-reminders";
import { noStoreHeaders } from "@/lib/security";

function matches(left: string, right: string) {
  const first = Buffer.from(left); const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}

// Chamada todo dia pelo agendador do próprio servidor (scripts/billing-reminder-scheduler.mjs)
// ou por um cron externo com o mesmo segredo.
export async function GET(request: Request) {
  const secret = process.env.EMAIL_CRON_SECRET?.trim();
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  if (!secret || !supplied || !matches(secret, supplied)) return NextResponse.json({ error: "Não autorizado" }, { status: 401, headers: noStoreHeaders() });
  const trigger = request.headers.get("x-pacelab-trigger") === "automatic" ? "AUTOMATIC" : "EXTERNAL";
  try {
    const result = await runBillingReminderTask(trigger);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 503, headers: noStoreHeaders() });
    return NextResponse.json(result, { headers: noStoreHeaders() });
  } catch (error) {
    console.error("email reminders cron failed", error);
    return NextResponse.json({ error: "Falha ao processar lembretes" }, { status: 503, headers: noStoreHeaders() });
  }
}
