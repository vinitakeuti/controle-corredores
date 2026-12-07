// Regras do estorno que valem no navegador e no servidor (sem banco).
import { paymentLabel } from "@/lib/format";

export const REFUND_REASON_MAX = 200;

export function refundedTotalCents(refunds: { amountCents: number }[]) {
  return refunds.reduce((total, refund) => total + refund.amountCents, 0);
}

/**
 * Situação do pagamento com os estornos registrados. Um pagamento marcado como
 * estornado pelo gateway, sem registro na gestão, conta como estorno total.
 */
export function paymentRefundSummary(payment: { status: string; amountCents: number; refunds: { amountCents: number }[] }) {
  const refundedCents = refundedTotalCents(payment.refunds);
  if (refundedCents > 0) {
    const full = refundedCents >= payment.amountCents;
    return { refundedCents, keptCents: Math.max(0, payment.amountCents - refundedCents), refundableCents: Math.max(0, payment.amountCents - refundedCents), label: full ? "Estornado" : "Estorno parcial" };
  }
  const gatewayRefunded = payment.status === "REFUNDED";
  return { refundedCents: 0, keptCents: gatewayRefunded ? 0 : payment.amountCents, refundableCents: payment.amountCents, label: paymentLabel(payment.status) };
}

/** Valor de cada parcela, com os centavos que sobram nas primeiras (aproximação do Asaas). */
export function installmentValuesCents(totalCents: number, count: number) {
  const safeCount = Math.max(1, Math.floor(count));
  const base = Math.floor(totalCents / safeCount);
  const extra = totalCents - base * safeCount;
  return Array.from({ length: safeCount }, (_, index) => base + (index < extra ? 1 : 0));
}

/** Estorno das parcelas que ainda não foram cobradas: o total menos as primeiras `kept` parcelas. */
export function refundForKeptInstallments(totalCents: number, count: number, kept: number) {
  const values = installmentValuesCents(totalCents, count);
  const keptCount = Math.min(values.length, Math.max(0, Math.floor(kept)));
  return totalCents - values.slice(0, keptCount).reduce((sum, value) => sum + value, 0);
}

/**
 * Valor digitado em reais para centavos: "1.350,00", "1350,5", "1350" ou "1350.00".
 * Com vírgula, ela é o decimal e os pontos separam milhares.
 */
export function parseMoneyToCents(value: string) {
  const text = value.trim().replace(/^R\$\s*/i, "").replace(/\s/g, "");
  if (!text) return null;
  let normalized: string;
  if (text.includes(",")) {
    if (!/^\d{1,3}(\.\d{3})*,\d{1,2}$|^\d+,\d{1,2}$/.test(text)) return null;
    normalized = text.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(text)) {
    normalized = text.replace(/\./g, "");
  } else if (/^\d+(\.\d{1,2})?$/.test(text)) {
    normalized = text;
  } else {
    return null;
  }
  const cents = Math.round(Number(normalized) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Centavos no formato do campo: 135000 → "1.350,00". */
export function centsToInput(cents: number) {
  return new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
}
