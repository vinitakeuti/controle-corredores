// Datas como "dia no calendário de Maceió" (AAAA-MM-DD). Maceió fica em UTC-03:00 o ano todo,
// então o dia local começa às 03:00 UTC. Sem dependências de servidor: pode ser usado no navegador.

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function dateKeyInMaceio(date: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Maceio", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function shiftDateKey(key: string, days: number) {
  return new Date(Date.parse(`${key}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Dias de um dia até o outro: 2026-12-10 → 2026-12-20 = 10. */
export function daysBetween(fromKey: string, toKey: string) {
  return Math.round((Date.parse(`${toKey}T00:00:00.000Z`) - Date.parse(`${fromKey}T00:00:00.000Z`)) / DAY_MS);
}

/** Meia-noite do dia em Maceió. */
export function startOfDateKey(key: string) {
  return new Date(`${key}T03:00:00.000Z`);
}

/** Mesmo horário, alguns dias depois: preserva a hora do vencimento original. */
export function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * DAY_MS);
}

/** "20 de dez. de 2026" a partir de um dia AAAA-MM-DD. */
export function formatDateKey(key: string) {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "medium", timeZone: "America/Maceio" }).format(startOfDateKey(key));
}
