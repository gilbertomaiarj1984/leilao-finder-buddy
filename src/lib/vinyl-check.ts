// Checagem visual "é vinil/LP?" dos lotes de pregões pequenos (módulo puro, client-safe).
// Pregão com poucos lotes costuma ser loja genérica que mistura itens; a IA olha a capa de
// cada lote e diz se é disco. O resultado só MARCA o lote (nunca apaga/oculta) e vira
// aprendizado para o filtro por texto (`verdictsAsExcluded`, alimenta "possível lixo").
import { extractJsonObject } from "./json-extract";
import { possibleTrashMap, type ExclusionSignal } from "./lot-exclusion";

/** Pregão com MENOS que isto de lotes (no que o app capturou) passa pela checagem visual. */
const SMALL_AUCTION_MAX = 10;

export type VinylCheckVerdict = {
  is_vinyl: boolean;
  confidence: string | null;
  reason: string | null;
};

export type VinylCheckRow = VinylCheckVerdict & { id: string; title_hash: string };

/** Ids de pregão (`idLeilao`) com menos de `max` lotes na lista dada. */
export function smallAuctionIds(
  lots: readonly { idLeilao: string }[],
  max = SMALL_AUCTION_MAX,
): Set<string> {
  const count = new Map<string, number>();
  for (const l of lots) count.set(l.idLeilao, (count.get(l.idLeilao) ?? 0) + 1);
  const small = new Set<string>();
  for (const [id, n] of count) if (n < max) small.add(id);
  return small;
}

/**
 * Lotes a checar: de pregão pequeno, com capa utilizável e ainda sem veredicto para o título
 * atual. Título mudou ⇒ checa de novo. `skipIds` = lotes que falharam repetidamente.
 */
export function selectLotsToVinylCheck<
  L extends { id: string; idLeilao: string; title: string; image: string | null },
>(
  lots: readonly L[],
  rows: readonly Pick<VinylCheckRow, "id" | "title_hash">[],
  hashOf: (title: string) => string,
  limit: number,
  skipIds?: ReadonlySet<string>,
): L[] {
  const small = smallAuctionIds(lots);
  const done = new Map(rows.map((r) => [r.id, r.title_hash]));
  const out: L[] = [];
  for (const l of lots) {
    if (out.length >= limit) break;
    if (!small.has(l.idLeilao)) continue;
    if (!l.image || !/^https?:\/\//i.test(l.image)) continue;
    if (skipIds?.has(l.id)) continue;
    if (done.get(l.id) === hashOf(l.title)) continue;
    out.push(l);
  }
  return out;
}

export const VINYL_CHECK_SYSTEM =
  "Você confere fotos de lotes de leilão no Brasil para dizer se o item é um DISCO DE VINIL " +
  "(LP, compacto, bolachão, 78 rpm, box de vinis). CD, DVD, K7, fita, livro, revista, toca-discos, " +
  "agulha, objeto, brinquedo ou qualquer outra coisa NÃO é vinil. Se a foto mostrar o disco ou a " +
  'capa de um LP/compacto, é vinil. Na dúvida real (foto ruim), use confidence "baixa". ' +
  "Responda SOMENTE com um objeto JSON, sem texto fora dele.";

export function buildVinylCheckPrompt(lot: { title: string; house: string }): string {
  return (
    "Este lote é um disco de vinil? Devolva um objeto JSON com EXATAMENTE estas chaves:\n" +
    '- "is_vinyl": true | false\n' +
    '- "confidence": "alta" | "media" | "baixa"\n' +
    '- "reason": em até 5 palavras, o que o item é (ex.: "LP de vinil", "CD", "livro", "toca-discos")\n\n' +
    "Use a imagem; o título pode ser genérico ou enganoso.\nLote:\n" +
    JSON.stringify({ titulo: lot.title, casa: lot.house }) +
    "\n\nResponda só com o objeto JSON."
  );
}

/** Lê o veredicto da IA. Null quando a resposta não dá para aproveitar. */
export function parseVinylCheck(text: string): VinylCheckVerdict | null {
  const obj = extractJsonObject(text);
  if (!obj) return null;
  const raw = obj["is_vinyl"];
  const is_vinyl =
    typeof raw === "boolean"
      ? raw
      : typeof raw === "string" && /^(true|sim)$/i.test(raw.trim())
        ? true
        : typeof raw === "string" && /^(false|nao|não)$/i.test(raw.trim())
          ? false
          : null;
  if (is_vinyl === null) return null;
  const c = typeof obj["confidence"] === "string" ? obj["confidence"].toLowerCase().trim() : "";
  const confidence = ["alta", "media", "baixa"].includes(c) ? c : null;
  const reason =
    typeof obj["reason"] === "string" && obj["reason"].trim()
      ? obj["reason"].trim().slice(0, 60)
      : null;
  return { is_vinyl, confidence, reason };
}

/** Só marca "não é vinil" quando a IA não está em dúvida (baixa confiança não marca). */
export function isFlaggedNotVinyl(v: Pick<VinylCheckVerdict, "is_vinyl" | "confidence">): boolean {
  return !v.is_vinyl && v.confidence !== "baixa";
}

/**
 * APRENDIZADO: veredictos "não é vinil" viram "lotes excluídos" sintéticos para o modelo de
 * "possível lixo" (`possibleTrashMap`): o motivo da IA ("CD", "livro") vira o indicador e o
 * título contribui com palavras-chave — lotes futuros parecidos são sinalizados só pelo texto,
 * sem gastar imagem. `lots` dá o título de cada id.
 */
export function verdictsAsExcluded(
  verdicts: readonly { id: string; reason: string | null }[],
  titleOf: (id: string) => string | null | undefined,
): { title: string; reason: string | null }[] {
  const out: { title: string; reason: string | null }[] = [];
  for (const v of verdicts) {
    const title = titleOf(v.id);
    if (title) out.push({ title, reason: v.reason });
  }
  return out;
}

/**
 * "Possível lixo" da listagem JÁ com a checagem visual: (1) os veredictos "não é vinil" entram
 * como lotes excluídos sintéticos (aprendizado do filtro por texto) e (2) o lote que a própria IA
 * marcou ganha o selo "IA: não parece vinil", que prevalece sobre o parecido-com-excluído.
 */
export function possibleTrashWithVinylCheck(
  lots: readonly { id: string; title: string; artist?: string | null }[],
  contentFor: (id: string) => (string | null | undefined)[],
  excluded: { title: string; keywords?: string[] | null; reason?: string | null }[],
  denylist: ReadonlySet<string> | undefined,
  marks: readonly { id: string; reason: string | null }[],
): Map<string, ExclusionSignal> {
  if (!marks.length) return possibleTrashMap(lots, contentFor, excluded, denylist);
  const titleById = new Map(lots.map((l) => [l.id, l.title]));
  const map = possibleTrashMap(
    lots,
    contentFor,
    [...excluded, ...verdictsAsExcluded(marks, (id) => titleById.get(id))],
    denylist,
  );
  for (const m of marks) {
    if (!titleById.has(m.id)) continue;
    map.set(m.id, {
      matchedTerms: m.reason ? [m.reason] : [],
      excludedTitle: "IA visual",
      source: "ai-visual",
    });
  }
  return map;
}
