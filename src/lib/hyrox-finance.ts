export type HyroxSalesSummary = { configured: boolean; count: number; totalCents: number };

// Pré-inscrições pagas das planilhas de HYROX no mês, vindas do serviço do HYROX (banco próprio), como a loja.
export async function getHyroxSalesSummary(month: string): Promise<HyroxSalesSummary> {
  const urlValue = process.env.HYROX_FINANCE_SUMMARY_URL;
  const sharedSecret = process.env.HYROX_AUTH_SHARED_SECRET;
  if (!urlValue || !sharedSecret) return { configured: false, count: 0, totalCents: 0 };

  try {
    const url = new URL(urlValue);
    url.searchParams.set("month", month);
    const response = await fetch(url, { cache: "no-store", headers: { "x-hyrox-auth-secret": sharedSecret }, signal: AbortSignal.timeout(5_000) });
    const payload: unknown = response.ok ? await response.json() : null;
    if (!payload || typeof payload !== "object") return { configured: true, count: 0, totalCents: 0 };
    const { count, totalCents } = payload as { count?: unknown; totalCents?: unknown };
    if (typeof count !== "number" || typeof totalCents !== "number" || !Number.isInteger(count) || !Number.isInteger(totalCents) || count < 0 || totalCents < 0) return { configured: true, count: 0, totalCents: 0 };
    return { configured: true, count, totalCents };
  } catch {
    return { configured: true, count: 0, totalCents: 0 };
  }
}
