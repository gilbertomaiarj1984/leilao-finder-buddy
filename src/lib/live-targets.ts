import { recentDayKeys } from "@/lib/vinyl-parse";

/** Quantos dias passados (contando hoje) ainda valem a leitura ao vivo do `peca.asp`. */
const LIVE_PAST_DAYS = 3;

/**
 * Filtra os alvos da leitura ao vivo (`getLotDetails`): hoje, futuro e sem dia conhecido ficam;
 * pregão passado só nos últimos `LIVE_PAST_DAYS` dias (o resto já tem o "vendido" das consultas
 * próprias e não precisa abrir a página da casa a cada visita à home).
 */
export function filterLiveTargets<T extends { day: string }>(
  targets: readonly T[],
  now = new Date(),
): T[] {
  const oldest = recentDayKeys(LIVE_PAST_DAYS, now).at(-1)!;
  return targets.filter((t) => !t.day || t.day >= oldest);
}
