import { db } from "@/lib/db-client.server";

import {
  resolveAiProvider,
  resolveGeminiModel,
  SYNC_CONCURRENCY,
  titleHash,
} from "./ai-eval.server";
import { runText } from "./ai-provider.server";
import {
  buildVinylCheckPrompt,
  isFlaggedNotVinyl,
  parseVinylCheck,
  selectLotsToVinylCheck,
  VINYL_CHECK_SYSTEM,
  type VinylCheckRow,
} from "./vinyl-check";

/** Lotes marcados "não é vinil" (só os que a IA não ficou em dúvida), para a UI. */
type NotVinylMark = { id: string; reason: string | null; confidence: string | null };

/** Veredictos "não é vinil" com confiança suficiente. Best-effort: [] em erro. */
export async function getNotVinylMarks(): Promise<NotVinylMark[]> {
  const { data, error } = await db
    .from<VinylCheckRow>("lot_vinyl_check")
    .select("id, is_vinyl, confidence, reason")
    .eq("is_vinyl", false);
  if (error) throw error;
  return (data ?? [])
    .filter((r) => isFlaggedNotVinyl(r))
    .map((r) => ({ id: r.id, reason: r.reason, confidence: r.confidence }));
}

async function getAllChecks(): Promise<Pick<VinylCheckRow, "id" | "title_hash">[]> {
  const { data, error } = await db.from<VinylCheckRow>("lot_vinyl_check").select("id, title_hash");
  if (error) throw error;
  return data ?? [];
}

/**
 * Passada da checagem visual: pega até `max` lotes de pregões com menos de 10 lotes que ainda não
 * têm veredicto, manda a capa para a IA (síncrono, sem Batches: o volume é pequeno e o Giba quer
 * o resultado na hora) e grava em `lot_vinyl_check`. Idempotente: o que já tem veredicto para o
 * título atual não é repetido. `done` = nada mais a checar.
 */
export async function runVinylCheckStep(max = 40) {
  const { aiConfigured } = await import("./ai-eval.server");
  if (!aiConfigured()) return { skipped: "nenhum provedor de IA configurado" as const };
  const { scrapeVinylLots } = await import("./leiloesbr-scrape.server");
  const [snapshot, rows] = await Promise.all([scrapeVinylLots(false), getAllChecks()]);
  const cap = Math.min(Math.max(Number(max) || 40, 1), 200);
  // Lotes que falharam duas vezes seguidas (ex.: imagem quebrada) saem da fila por alguns dias.
  const { noteAiResults, loadSkippableIds } = await import("./ai-failures.server");
  const hashById = new Map(snapshot.lots.map((l) => [l.id, titleHash(l.title)]));
  const skip = await loadSkippableIds("vinyl", (id) => hashById.get(id) ?? null);
  const lots = selectLotsToVinylCheck(snapshot.lots, rows, titleHash, cap, skip);
  if (!lots.length) return { done: true as const, checked: 0, flagged: 0, failed: 0, error: null };

  const provider = await resolveAiProvider();
  const geminiModel = await resolveGeminiModel();
  const out: (VinylCheckRow & { model: string })[] = [];
  let failed = 0;
  const failedIds: string[] = [];
  let firstError = null as string | null;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const lot = lots[cursor++];
      if (!lot) return;
      try {
        const r = await runText(
          {
            system: VINYL_CHECK_SYSTEM,
            maxTokens: 100,
            text: buildVinylCheckPrompt(lot),
            image: lot.image,
            json: true,
          },
          provider,
          geminiModel,
        );
        const v = parseVinylCheck(r.text);
        if (!v) {
          failed += 1;
          failedIds.push(lot.id);
          continue;
        }
        out.push({ id: lot.id, title_hash: titleHash(lot.title), model: r.model, ...v });
      } catch (error) {
        failed += 1;
        failedIds.push(lot.id);
        firstError ??= (error as Error)?.message || String(error);
        console.error(`[vinyl-check] falha no lote ${lot.id}`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, lots.length) }, worker));

  if (out.length) {
    const { error } = await db.from("lot_vinyl_check").upsert(
      out.map((r) => ({ ...r, checked_at: new Date().toISOString() })),
      { onConflict: "id" },
    );
    if (error) throw new Error(`Não foi possível gravar a checagem de vinil: ${error.message}`);
  }
  await noteAiResults("vinyl", {
    failed: failedIds.map((id) => ({ id, hash: hashById.get(id) ?? "" })),
    succeededIds: out.map((r) => r.id),
  });
  return {
    done: lots.length < cap,
    checked: out.length,
    flagged: out.filter((r) => isFlaggedNotVinyl(r)).length,
    failed,
    error: firstError,
  };
}
