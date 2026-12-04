import { db } from "@/lib/db-client.server";
import {
  mutateAppState,
  parseObject,
  parseStringList,
  parseStringMap,
  unionStrings,
} from "@/lib/app-state-mutate.server";

// Definido localmente (mesma forma do `OwnedFeedback` de `wantlist-match`) para o módulo do
// SERVIDOR não depender de um módulo client-safe — evita surpresas de bundling no servidor.
type OwnedFeedback = {
  lotId: string;
  itemId: string;
  verdict: "pos" | "neg";
  artist: string[];
  album: string[];
  year: number | null;
};

const VERIFIED_HOUSES_KEY = "verified_houses";
const WATCH_REMOVED_KEY = "watch_removed";
const LOT_EDITION_KEY = "lot_edition";
const USER_INTERESTS_KEY = "user_interests";
const AI_BATCH_KEY = "ai_batch";
const AI_IDENT_BATCH_KEY = "ai_ident_batch";
const AI_MODE_KEY = "ai_mode";
const AI_PROVIDER_KEY = "ai_provider";
const AI_PROVIDER_WATCHED_KEY = "ai_provider_watched";
const GEMINI_MODEL_KEY = "gemini_model";
const ANTHROPIC_MODEL_KEY = "anthropic_model";
const COLLECTION_LINKS_KEY = "collection_links";
const COLLECTION_FEEDBACK_KEY = "collection_feedback";
const SALES_CAPTURED_KEY = "sales_captured";
const ANALYTICS_ARTIST_ALIASES_KEY = "analytics_artist_aliases";
const ANALYTICS_ALBUM_ALIASES_KEY = "analytics_album_aliases";
const ANALYTICS_SALE_OVERRIDES_KEY = "analytics_sale_overrides";
const ANALYTICS_EXCLUDED_SALES_KEY = "analytics_excluded_sales";
const ANALYTICS_EXCLUDED_ARTISTS_KEY = "analytics_excluded_artists";
const TRASH_KEYWORD_DENYLIST_KEY = "trash_keyword_denylist";
const COLLECTION_KEYWORD_DENYLIST_KEY = "collection_keyword_denylist";

/**
 * Casas de leilão marcadas como "verificadas" (chaves `${dia}|${casa}`). Global, um
 * único registro em `app_state` (mesmo modelo do baseline). ANTES ficava só no
 * localStorage do navegador — trocar de dispositivo/navegador ou usar a URL de
 * preview (outra origem) perdia a marcação. Agora é durável no banco (`app_state`).
 */
export async function getVerifiedHouses(): Promise<string[]> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", VERIFIED_HOUSES_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return Array.isArray(value)
      ? (value as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
  } catch (error) {
    console.error("[app-state] não foi possível ler as casas verificadas (usando vazio)", error);
    return [];
  }
}

export async function setVerifiedHouses(keys: string[]): Promise<{ savedAt: string }> {
  const savedAt = new Date().toISOString();
  const unique = [...new Set(keys.filter((k) => typeof k === "string" && k))];
  const { error } = await db
    .from("app_state")
    .upsert(
      { key: VERIFIED_HOUSES_KEY, value: unique, updated_at: savedAt },
      { onConflict: "key" },
    );
  if (error) {
    console.error("[app-state] não foi possível gravar as casas verificadas", error);
    throw new Error(`Não foi possível gravar as casas verificadas: ${error.message}`);
  }
  return { savedAt };
}

/** Tempo que um "desvigiado" fica registrado — cobre a vida máxima de um item no acumulador do cliente. */
const WATCH_REMOVED_TTL_MS = 4 * 24 * 60 * 60 * 1000;

/** Normaliza o registro de desvigiados e descarta o que passou do TTL. */
function parseWatchRemoved(raw: unknown): Record<string, string> {
  const cutoff = Date.now() - WATCH_REMOVED_TTL_MS;
  const out: Record<string, string> = {};
  for (const [id, at] of Object.entries(parseObject(raw)))
    if (typeof at === "string" && Date.parse(at) > cutoff) out[id] = at;
  return out;
}

async function readWatchRemoved(): Promise<Record<string, string>> {
  const { data, error } = await db
    .from("app_state")
    .select("value")
    .eq("key", WATCH_REMOVED_KEY)
    .maybeSingle();
  if (error) throw error;
  return parseWatchRemoved(data?.value);
}

/**
 * Ids de lotes que o usuário DESVIGIOU pelo app (global, em `app_state` — vale para todos os
 * dispositivos). O acumulador de vigiados fica no `localStorage` de cada aparelho e, depois que o
 * leilão começa, "sumiu da conta" não distingue "desvigiei" de "o leilão acabou"; este registro
 * desfaz a ambiguidade e faz o desvigiar em um aparelho valer nos outros.
 */
export async function getWatchRemoved(): Promise<string[]> {
  try {
    return Object.keys(await readWatchRemoved());
  } catch (error) {
    console.error("[app-state] não foi possível ler os desvigiados (usando vazio)", error);
    return [];
  }
}

/** Registra (`watched=false`) ou limpa (`watched=true`, revigiou) o desvigiado de um lote. */
export async function setWatchRemoved(id: string, watched: boolean): Promise<void> {
  try {
    await mutateAppState(WATCH_REMOVED_KEY, parseWatchRemoved, (current) => {
      if (watched) delete current[id];
      else current[id] = new Date().toISOString();
      return current;
    });
  } catch (error) {
    // Best-effort: a vigia em si já foi sincronizada com o LeilõesBR.
    console.error("[app-state] não foi possível gravar o desvigiado", error);
  }
}

/** Sobrescrita manual da edição de um LOTE ("modern" | "period" | "original"), por id do lote. */
type LotEditionMap = Record<string, "modern" | "period" | "original">;
const LOT_EDITION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type LotEditionEntry = { e: "modern" | "period" | "original"; at: string };

/** Normaliza as edições manuais e descarta as que passaram do TTL. */
function parseLotEditions(raw: unknown): Record<string, LotEditionEntry> {
  const cutoff = Date.now() - LOT_EDITION_TTL_MS;
  const out: Record<string, LotEditionEntry> = {};
  for (const [id, v] of Object.entries(parseObject(raw))) {
    const e = (v as { e?: unknown } | null)?.e;
    const at = (v as { at?: unknown } | null)?.at;
    if (
      (e === "modern" || e === "period" || e === "original") &&
      typeof at === "string" &&
      Date.parse(at) > cutoff
    ) {
      out[id] = { e, at };
    }
  }
  return out;
}

async function readLotEditions(): Promise<Record<string, LotEditionEntry>> {
  const { data, error } = await db
    .from("app_state")
    .select("value")
    .eq("key", LOT_EDITION_KEY)
    .maybeSingle();
  if (error) throw error;
  return parseLotEditions(data?.value);
}

/** Edições marcadas à mão por lote (vale para todos os dispositivos). Falha → vazio. */
export async function getLotEditions(): Promise<LotEditionMap> {
  try {
    const raw = await readLotEditions();
    const out: LotEditionMap = {};
    for (const [id, v] of Object.entries(raw)) out[id] = v.e as LotEditionMap[string];
    return out;
  } catch (error) {
    console.error("[app-state] não foi possível ler as edições dos lotes (usando vazio)", error);
    return {};
  }
}

/** Grava (ou limpa, com `null`) a edição manual de um lote; expira em 30 dias (os lotes saem da janela). */
export async function setLotEdition(
  lotId: string,
  edition: "modern" | "period" | "original" | null,
): Promise<void> {
  try {
    await mutateAppState(LOT_EDITION_KEY, parseLotEditions, (current) => {
      if (edition) current[lotId] = { e: edition, at: new Date().toISOString() };
      else delete current[lotId];
      return current;
    });
  } catch (error) {
    throw new Error(
      `Não foi possível gravar a edição do lote: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Termos que o usuário já confirmou NÃO indicarem "possível lixo" (clicou no badge do
 * `LotCard` para dizer "isto não é lixo") — ver `src/lib/lot-exclusion.ts`. Filtrados de
 * AMBOS os lados da comparação por palavras-chave (o lote novo e os já excluídos), então o
 * aprendizado vale pra qualquer lote futuro, não só o que foi clicado. Só cresce (nunca
 * esquece um termo já negado) — mesmo padrão array simples de `verified_houses`.
 */
export async function getTrashKeywordDenylist(): Promise<string[]> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", TRASH_KEYWORD_DENYLIST_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return Array.isArray(value)
      ? (value as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
  } catch (error) {
    console.error(
      "[app-state] não foi possível ler os termos negados de 'possível lixo' (usando vazio)",
      error,
    );
    return [];
  }
}

/** Acrescenta termos à negação (união atômica — nunca remove). */
export async function addTrashKeywordDenylist(terms: string[]): Promise<{ savedAt: string }> {
  const clean = terms.filter((t): t is string => typeof t === "string" && t.length > 0);
  if (!clean.length) return { savedAt: new Date().toISOString() };
  try {
    await mutateAppState(TRASH_KEYWORD_DENYLIST_KEY, parseStringList, (cur) =>
      unionStrings(cur, clean),
    );
  } catch (error) {
    console.error(
      "[app-state] não foi possível gravar os termos negados de 'possível lixo'",
      error,
    );
    throw new Error(
      `Não foi possível gravar: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { savedAt: new Date().toISOString() };
}

/**
 * Termos que o usuário já confirmou serem GENÉRICOS demais para casar um disco da Coleção
 * (ex.: "sucessos" fazendo dois discos diferentes do mesmo artista casarem por engano) — ver
 * `src/lib/wantlist-match.ts` (`ownedScore`). Mesmo padrão do `trash_keyword_denylist`: filtrado
 * dos tokens distintivos/genéricos do disco ANTES de calcular a cobertura, então o aprendizado
 * vale pra qualquer lote futuro, não só o que gerou o falso positivo. Só cresce.
 */
export async function getCollectionKeywordDenylist(): Promise<string[]> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", COLLECTION_KEYWORD_DENYLIST_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return Array.isArray(value)
      ? (value as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
  } catch (error) {
    console.error(
      "[app-state] não foi possível ler os termos genéricos da Coleção (usando vazio)",
      error,
    );
    return [];
  }
}

/** Acrescenta termos à negação (união atômica — nunca remove). */
export async function addCollectionKeywordDenylist(terms: string[]): Promise<{ savedAt: string }> {
  const clean = terms.filter((t): t is string => typeof t === "string" && t.length > 0);
  if (!clean.length) return { savedAt: new Date().toISOString() };
  try {
    await mutateAppState(COLLECTION_KEYWORD_DENYLIST_KEY, parseStringList, (cur) =>
      unionStrings(cur, clean),
    );
  } catch (error) {
    console.error("[app-state] não foi possível gravar os termos genéricos da Coleção", error);
    throw new Error(
      `Não foi possível gravar: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { savedAt: new Date().toISOString() };
}

/**
 * Lista de interesses do usuário (artistas/álbuns/gêneros que ele curte), usada pela
 * página "Análise de Lotes" para marcar/priorizar os lotes que casam com ela. Global,
 * um único registro em `app_state` (mesmo modelo das casas verificadas).
 */
export async function getUserInterests(): Promise<string[]> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", USER_INTERESTS_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return Array.isArray(value)
      ? (value as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
  } catch (error) {
    console.error("[app-state] não foi possível ler os interesses (usando vazio)", error);
    return [];
  }
}

export async function setUserInterests(items: string[]): Promise<{ savedAt: string }> {
  const savedAt = new Date().toISOString();
  // Normaliza: aparado, sem vazios, sem duplicatas (preservando a ordem).
  const clean = [
    ...new Set(items.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean)),
  ];
  const { error } = await db
    .from("app_state")
    .upsert({ key: USER_INTERESTS_KEY, value: clean, updated_at: savedAt }, { onConflict: "key" });
  if (error) {
    console.error("[app-state] não foi possível gravar os interesses", error);
    throw new Error(`Não foi possível gravar os interesses: ${error.message}`);
  }
  return { savedAt };
}

/**
 * Relação manual lote → disco da Coleção ("já tenho"). Override EXPLÍCITO por lote:
 * - `"<collectionItemId>"` → vínculo confirmado pelo usuário;
 * - `false`               → "não tenho este disco" (sobrepõe o casamento automático);
 * - chave ausente         → vale o casamento automático (+ aprendizado).
 * `lotId = ${idLeilao}-${idPeca}`. Global, um único registro em `app_state`.
 */
type CollectionLinks = Record<string, string | false>;

function parseCollectionLinks(raw: unknown): CollectionLinks {
  const out: CollectionLinks = {};
  for (const [k, v] of Object.entries(parseObject(raw))) {
    if (v === false || typeof v === "string") out[k] = v;
  }
  return out;
}

export async function getCollectionLinks(): Promise<CollectionLinks> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", COLLECTION_LINKS_KEY)
      .maybeSingle();
    if (error) throw error;
    return parseCollectionLinks(data?.value);
  } catch (error) {
    console.error("[app-state] não foi possível ler os vínculos da coleção (usando vazio)", error);
    return {};
  }
}

/**
 * Aplica UMA mudança no mapa de vínculos (atômico): `null` apaga a chave
 * (volta ao automático); string/false gravam o vínculo/rejeição.
 */
export async function setCollectionLink(
  lotId: string,
  value: string | false | null,
): Promise<{ savedAt: string }> {
  try {
    await mutateAppState(COLLECTION_LINKS_KEY, parseCollectionLinks, (links) => {
      if (value === null) delete links[lotId];
      else links[lotId] = value;
      return links;
    });
  } catch (error) {
    console.error("[app-state] não foi possível gravar os vínculos da coleção", error);
    throw new Error(
      `Não foi possível gravar os vínculos da coleção: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { savedAt: new Date().toISOString() };
}

/**
 * Aprendizado por assinatura: cada decisão (confirmar/negar) guarda como o disco
 * apareceu no lote, para SUGERIR (nunca marcar sozinho) em outros lotes parecidos.
 */
function parseCollectionFeedback(raw: unknown): OwnedFeedback[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).filter(
    (e): e is OwnedFeedback =>
      !!e &&
      typeof e === "object" &&
      typeof (e as OwnedFeedback).lotId === "string" &&
      typeof (e as OwnedFeedback).itemId === "string" &&
      ((e as OwnedFeedback).verdict === "pos" || (e as OwnedFeedback).verdict === "neg") &&
      Array.isArray((e as OwnedFeedback).artist) &&
      Array.isArray((e as OwnedFeedback).album),
  );
}

export async function getCollectionFeedback(): Promise<OwnedFeedback[]> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", COLLECTION_FEEDBACK_KEY)
      .maybeSingle();
    if (error) throw error;
    return parseCollectionFeedback(data?.value);
  } catch (error) {
    console.error("[app-state] não foi possível ler o feedback da coleção (usando vazio)", error);
    return [];
  }
}

async function mutateCollectionFeedback(
  change: (entries: OwnedFeedback[]) => OwnedFeedback[],
): Promise<void> {
  try {
    await mutateAppState(COLLECTION_FEEDBACK_KEY, parseCollectionFeedback, change);
  } catch (error) {
    console.error("[app-state] não foi possível gravar o feedback da coleção", error);
    throw new Error(
      `Não foi possível gravar o feedback da coleção: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Acrescenta uma entrada de aprendizado, deduplicando por `lotId`+`verdict` (atômico). */
export async function addCollectionFeedback(entry: OwnedFeedback): Promise<void> {
  await mutateCollectionFeedback((entries) => [
    ...entries.filter((e) => !(e.lotId === entry.lotId && e.verdict === entry.verdict)),
    entry,
  ]);
}

/** Remove todo o aprendizado originado de um lote (usado no "reativar automático"). */
export async function removeCollectionFeedbackByLot(lotId: string): Promise<void> {
  await mutateCollectionFeedback((entries) => entries.filter((e) => e.lotId !== lotId));
}

/**
 * Leilões cujo catálogo já foi varrido para capturar vendas (`lot_sales`). Uma vez que o
 * leilão terminou, o catálogo é estável, então gravamos o `idLeilao` aqui e não voltamos a
 * buscá-lo — é o checkpoint que torna a varredura/backfill idempotente e incremental
 * (processa um bloco por rodada até esgotar o backlog). Global, um registro em `app_state`.
 */
export async function getSalesCaptured(): Promise<Set<string>> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", SALES_CAPTURED_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return new Set(
      Array.isArray(value)
        ? (value as unknown[]).filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch (error) {
    console.error("[app-state] não foi possível ler os leilões capturados (usando vazio)", error);
    return new Set();
  }
}

/** Limpa o checkpoint de vendas capturadas (para re-capturar tudo, ex.: após ajustar o parser). */
export async function clearSalesCaptured(): Promise<void> {
  const { error } = await db.from("app_state").delete().eq("key", SALES_CAPTURED_KEY);
  if (error) console.error("[app-state] não foi possível limpar o checkpoint de vendas", error);
}

/** Acrescenta `idLeilao`s ao conjunto de leilões já capturados (união atômica). */
export async function markSalesCaptured(idLeiloes: string[]): Promise<void> {
  const clean = idLeiloes.filter((s) => typeof s === "string" && s);
  if (!clean.length) return;
  try {
    await mutateAppState(SALES_CAPTURED_KEY, parseStringList, (cur) => unionStrings(cur, clean));
  } catch (error) {
    console.error("[app-state] não foi possível gravar os leilões capturados", error);
    throw new Error(
      `Não foi possível gravar os leilões capturados: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Apelidos (aprendizado manual) do Vinil Analytics: curadoria do usuário sobre o agrupamento
 * artista → álbum, aplicada em `buildAnalytics` (ver `analytics.ts`). Mesmo modelo de override
 * durável da Coleção (`collection_links`) — um registro por chave em `app_state`:
 * - **`analytics_artist_aliases`** (`Record<artistKey, nomeCanônico>`): renomear/fundir artistas.
 *   `artistKey` = `normalizeForMatch(artista)`. Renomear = 1 chave → novo nome; fundir = as
 *   chaves de origem → o MESMO nome (caem no mesmo grupo). Vale nos dados atuais E futuros.
 * - **`analytics_album_aliases`** (`Record<"${artistKey}|${albumKey}", nomeCanônico>`):
 *   renomear/fundir álbuns no escopo do artista (chave já com o `artistKey` FINAL, pós-alias).
 */
type SaleOverride = { artist?: string; album?: string };

type AnalyticsAliases = {
  artists: Record<string, string>;
  albums: Record<string, string>;
  // Correção POR VENDA (aprendizado por `lot_id`): define artista/álbum de UMA venda específica,
  // usada para separar os "(álbum não identificado)" — vale por cima do agrupamento automático,
  // e os apelidos por nome ainda aplicam depois. Ver `buildAnalytics`.
  sales: Record<string, SaleOverride>;
  // EXCLUSÕES (ocultar do Analytics, sem deletar do banco): `excludedSales` por `lot_id`,
  // `excludedArtists` por CHAVE de artista (chave final + `sourceKeys`). O valor é um rótulo
  // amigável (nome do artista / "artista — álbum") só para a UI listar os "Ocultos" e reincluir.
  excludedSales: Record<string, string>;
  excludedArtists: Record<string, string>;
};

async function readStringMap(key: string): Promise<Record<string, string>> {
  const { data, error } = await db.from("app_state").select("value").eq("key", key).maybeSingle();
  if (error) throw error;
  return parseStringMap(data?.value);
}

function parseSaleOverrides(raw: unknown): Record<string, SaleOverride> {
  const out: Record<string, SaleOverride> = {};
  for (const [k, v] of Object.entries(parseObject(raw))) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    const entry: SaleOverride = {};
    if (typeof o["artist"] === "string" && o["artist"].trim()) entry.artist = o["artist"];
    if (typeof o["album"] === "string" && o["album"].trim()) entry.album = o["album"];
    if (entry.artist || entry.album) out[k] = entry;
  }
  return out;
}

/** Lê o mapa de correções POR VENDA (`Record<lotId, {artist?, album?}>`). */
async function readSaleOverrides(): Promise<Record<string, SaleOverride>> {
  const { data, error } = await db
    .from("app_state")
    .select("value")
    .eq("key", ANALYTICS_SALE_OVERRIDES_KEY)
    .maybeSingle();
  if (error) throw error;
  return parseSaleOverrides(data?.value);
}

/** Lê os apelidos de artista/álbum, correções por venda e exclusões do Analytics. Best-effort. */
export async function getAnalyticsAliases(): Promise<AnalyticsAliases> {
  try {
    const [artists, albums, sales, excludedSales, excludedArtists] = await Promise.all([
      readStringMap(ANALYTICS_ARTIST_ALIASES_KEY),
      readStringMap(ANALYTICS_ALBUM_ALIASES_KEY),
      readSaleOverrides(),
      readStringMap(ANALYTICS_EXCLUDED_SALES_KEY),
      readStringMap(ANALYTICS_EXCLUDED_ARTISTS_KEY),
    ]);
    return { artists, albums, sales, excludedSales, excludedArtists };
  } catch (error) {
    console.error(
      "[app-state] não foi possível ler os apelidos do Analytics (usando vazio)",
      error,
    );
    return { artists: {}, albums: {}, sales: {}, excludedSales: {}, excludedArtists: {} };
  }
}

/**
 * Aplica `change` a um mapa do Analytics de forma atômica (linha travada na transação; erro de
 * leitura aborta sem gravar) e invalida o índice de vendas passadas da IA.
 */
async function mutateAnalyticsMap<T>(
  key: string,
  parse: (raw: unknown) => T,
  change: (map: T) => T,
  errorMessage: string,
): Promise<{ savedAt: string }> {
  try {
    await mutateAppState(key, parse, change);
  } catch (error) {
    console.error(`[app-state] não foi possível gravar ${key}`, error);
    throw new Error(`${errorMessage}: ${error instanceof Error ? error.message : String(error)}`);
  }
  await dropPastSalesIndex();
  return { savedAt: new Date().toISOString() };
}

/** O Analytics mudou (apelido, correção, exclusão): a comparação de vendas da IA precisa reler. */
async function dropPastSalesIndex(): Promise<void> {
  const { invalidatePastSalesIndex } = await import("./past-sales.server");
  invalidatePastSalesIndex();
}

const ALIAS_ERROR = "Não foi possível gravar os apelidos";

/**
 * Exclui/reinclui UMA venda do Analytics (`lotId`). `label` é um rótulo amigável só para a UI de
 * "Ocultos"; `excluded=false` remove a exclusão (reinclui). Atômico.
 */
export async function setAnalyticsExcludedSale(
  lotId: string,
  excluded: boolean,
  label = "",
): Promise<{ savedAt: string }> {
  const id = typeof lotId === "string" ? lotId.trim() : "";
  if (!id) return { savedAt: new Date().toISOString() };
  return mutateAnalyticsMap(
    ANALYTICS_EXCLUDED_SALES_KEY,
    parseStringMap,
    (map) => {
      if (excluded) map[id] = label.trim() || id;
      else delete map[id];
      return map;
    },
    ALIAS_ERROR,
  );
}

/**
 * Exclui/reinclui um ARTISTA inteiro do Analytics. `keys` são as chaves do grupo (a `key` final e
 * as `sourceKeys`); `label` é o nome exibido. `excluded=false` reinclui. Atômico.
 */
export async function setAnalyticsExcludedArtist(
  keys: string[],
  excluded: boolean,
  label = "",
): Promise<{ savedAt: string }> {
  const list = [...new Set(keys.filter((k) => typeof k === "string" && k))];
  if (!list.length) return { savedAt: new Date().toISOString() };
  return mutateAnalyticsMap(
    ANALYTICS_EXCLUDED_ARTISTS_KEY,
    parseStringMap,
    (map) => {
      for (const k of list) {
        if (excluded) map[k] = label.trim() || k;
        else delete map[k];
      }
      return map;
    },
    ALIAS_ERROR,
  );
}

/**
 * Define/limpa a correção de UMA venda (`lotId`): grava `{artist?, album?}` ou remove a chave
 * quando `value` é null (volta ao automático).
 */
export async function setAnalyticsSaleOverride(
  lotId: string,
  value: SaleOverride | null,
): Promise<{ savedAt: string }> {
  return setAnalyticsSaleOverrides([lotId], value);
}

/**
 * Mesma correção por venda, para VÁRIOS lotes numa única mutação atômica (mover um álbum
 * inteiro de artista).
 */
export async function setAnalyticsSaleOverrides(
  lotIds: string[],
  value: SaleOverride | null,
): Promise<{ savedAt: string }> {
  const ids = [
    ...new Set(lotIds.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)),
  ];
  if (!ids.length) return { savedAt: new Date().toISOString() };
  const entry: SaleOverride = {};
  if (value?.artist && value.artist.trim()) entry.artist = value.artist.trim();
  if (value?.album && value.album.trim()) entry.album = value.album.trim();
  return mutateAnalyticsMap(
    ANALYTICS_SALE_OVERRIDES_KEY,
    parseSaleOverrides,
    (map) => {
      for (const id of ids) {
        if (!entry.artist && !entry.album) delete map[id];
        else map[id] = { ...entry };
      }
      return map;
    },
    "Não foi possível gravar a correção da venda",
  );
}

/**
 * Grava um apelido de ARTISTA (renomear/fundir): cada chave em `sourceKeys` passa a apontar para
 * `name`. Chaves normalizadas ausentes/vazias e a `name` vazia são ignoradas. Atômico.
 */
export async function setAnalyticsArtistAlias(
  sourceKeys: string[],
  name: string,
): Promise<{ savedAt: string }> {
  const clean = name.trim();
  const keys = sourceKeys.filter((k) => typeof k === "string" && k);
  if (!clean || !keys.length) return { savedAt: new Date().toISOString() };
  return mutateAnalyticsMap(
    ANALYTICS_ARTIST_ALIASES_KEY,
    parseStringMap,
    (map) => {
      for (const k of keys) map[k] = clean;
      return map;
    },
    ALIAS_ERROR,
  );
}

/**
 * Grava um apelido de ÁLBUM (renomear/fundir) no escopo do artista: cada chave em `keys`
 * (`"${artistKey}|${albumKey}"`) passa a apontar para `name`. Atômico.
 */
export async function setAnalyticsAlbumAlias(
  keys: string[],
  name: string,
): Promise<{ savedAt: string }> {
  const clean = name.trim();
  const list = keys.filter((k) => typeof k === "string" && k);
  if (!clean || !list.length) return { savedAt: new Date().toISOString() };
  return mutateAnalyticsMap(
    ANALYTICS_ALBUM_ALIASES_KEY,
    parseStringMap,
    (map) => {
      for (const k of list) map[k] = clean;
      return map;
    },
    ALIAS_ERROR,
  );
}

/** Remove um apelido (desfazer): `kind` escolhe o mapa; `key` é a chave a apagar. */
export async function clearAnalyticsAlias(
  kind: "artist" | "album",
  key: string,
): Promise<{ savedAt: string }> {
  const mapKey = kind === "artist" ? ANALYTICS_ARTIST_ALIASES_KEY : ANALYTICS_ALBUM_ALIASES_KEY;
  return mutateAnalyticsMap(
    mapKey,
    parseStringMap,
    (map) => {
      delete map[key];
      return map;
    },
    ALIAS_ERROR,
  );
}

/**
 * Modo da avaliação por IA (controla o gasto de créditos da rodada automática do cron):
 * - `"off"`     → desligada (o cron não coleta nem submete nada).
 * - `"all"`     → avalia todos os lotes novos (comportamento histórico).
 * - `"watched"` → só os lotes que o usuário VIGIA ou já deu LANCE (união). Padrão.
 * Global, um único registro em `app_state` (mesmo modelo das casas verificadas). NÃO afeta
 * a análise SOB DEMANDA (botões por dia/casa), que é explícita e sempre roda.
 */
type AiMode = "off" | "all" | "watched";

const AI_MODES: readonly AiMode[] = ["off", "all", "watched"] as const;

/** Modo padrão quando nada foi configurado: econômico (só vigiados + lances). */
const DEFAULT_AI_MODE: AiMode = "watched";

export async function getAiMode(): Promise<AiMode> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_MODE_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return typeof value === "string" && (AI_MODES as readonly string[]).includes(value)
      ? (value as AiMode)
      : DEFAULT_AI_MODE;
  } catch (error) {
    console.error("[app-state] não foi possível ler o modo da IA (usando padrão)", error);
    return DEFAULT_AI_MODE;
  }
}

export async function setAiMode(mode: AiMode): Promise<{ savedAt: string }> {
  if (!(AI_MODES as readonly string[]).includes(mode)) {
    throw new Error(`Modo da IA inválido: ${mode}`);
  }
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert({ key: AI_MODE_KEY, value: mode, updated_at: savedAt }, { onConflict: "key" });
  if (error) {
    console.error("[app-state] não foi possível gravar o modo da IA", error);
    throw new Error(`Não foi possível gravar o modo da IA: ${error.message}`);
  }
  return { savedAt };
}

/**
 * Provedor de IA PADRÃO (qual modelo usar quando o usuário não escolhe explicitamente):
 * `"anthropic"` (Claude) ou `"gemini"` (Google). Global, um registro em `app_state`.
 * Declarado localmente para o módulo do SERVIDOR não depender do client-safe `ai-provider.ts`
 * (mesma lição do `OwnedFeedback`). Precedência: `app_state` → env `AI_PROVIDER` → `anthropic`.
 */
type AiProvider = "anthropic" | "gemini" | "groq";

const AI_PROVIDERS: readonly AiProvider[] = ["anthropic", "gemini", "groq"] as const;

function envDefaultProvider(): AiProvider {
  const env = process.env["AI_PROVIDER"];
  return typeof env === "string" && (AI_PROVIDERS as readonly string[]).includes(env)
    ? (env as AiProvider)
    : "anthropic";
}

export async function getAiProvider(): Promise<AiProvider> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_PROVIDER_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    if (typeof value === "string" && (AI_PROVIDERS as readonly string[]).includes(value)) {
      return value as AiProvider;
    }
    return envDefaultProvider();
  } catch (error) {
    console.error("[app-state] não foi possível ler o provedor de IA (usando padrão)", error);
    return envDefaultProvider();
  }
}

export async function setAiProvider(provider: AiProvider): Promise<{ savedAt: string }> {
  if (!(AI_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Provedor de IA inválido: ${provider}`);
  }
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert({ key: AI_PROVIDER_KEY, value: provider, updated_at: savedAt }, { onConflict: "key" });
  if (error) {
    console.error("[app-state] não foi possível gravar o provedor de IA", error);
    throw new Error(`Não foi possível gravar o provedor de IA: ${error.message}`);
  }
  return { savedAt };
}

/**
 * IA própria dos lotes que você acompanha (vigiados, lances, "de olho" e sacola). `null` = segue a
 * IA padrão (`ai_provider`). O modelo de cada provedor continua o global (`gemini_model` etc.).
 */
export async function getAiProviderWatched(): Promise<AiProvider | null> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_PROVIDER_WATCHED_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    return typeof value === "string" && (AI_PROVIDERS as readonly string[]).includes(value)
      ? (value as AiProvider)
      : null;
  } catch (error) {
    console.error("[app-state] não foi possível ler a IA dos vigiados (seguindo a padrão)", error);
    return null;
  }
}

export async function setAiProviderWatched(
  provider: AiProvider | null,
): Promise<{ savedAt: string }> {
  if (provider !== null && !(AI_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Provedor de IA inválido: ${provider}`);
  }
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert(
      { key: AI_PROVIDER_WATCHED_KEY, value: provider, updated_at: savedAt },
      { onConflict: "key" },
    );
  if (error) {
    console.error("[app-state] não foi possível gravar a IA dos vigiados", error);
    throw new Error(`Não foi possível gravar a IA dos vigiados: ${error.message}`);
  }
  return { savedAt };
}

/**
 * Modelo do Gemini escolhido pelo usuário. Global, um registro em `app_state`. Mesma lição do
 * `AiProvider` acima: declarado localmente pro servidor não depender do client-safe
 * `ai-provider.ts` — mantenha as duas listas em sincronia (`GEMINI_MODELS`/`GEMINI_MODEL_LABELS`
 * lá). ⚠️ v0.69.2 tinha uma lista de 6 ids "prováveis" achados em busca na web — testado em
 * produção pelo usuário no mesmo dia: `gemini-flash-lite-latest` e `gemini-3.5-flash-lite`
 * voltam 400 INVALID_ARGUMENT (não existem); `gemini-3.1-flash-lite` funciona (confirmado).
 * `gemini-3.7-flash`/`gemini-3.6-flash`/`gemini-3.1-pro` nunca testados, tirados da lista.
 * v0.69.3 fica só com os TRÊS ids confirmados: `gemini-3.1-flash-lite` (padrão — mais barato
 * sem prazo de desligamento anunciado), `gemini-2.5-flash-lite` (fallback de quota desde o
 * v0.69.0, mais barato ainda, mas desliga em 16/out/2026) e `gemini-flash-latest` (padrão
 * histórico desde o v0.27.0). Precedência: `app_state` → env `GEMINI_MODEL` → padrão de fábrica.
 */
// DUP(modelos): lista/padrão dos modelos Gemini repetidos em 4 arquivos — centralizar em `ai-models.ts`.
const GEMINI_MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"] as const;
const ANTHROPIC_MODELS = ["claude-haiku-5-5"] as const;
type AnthropicModel = (typeof ANTHROPIC_MODELS)[number];
type GeminiModel = (typeof GEMINI_MODELS)[number];

function envDefaultGeminiModel(): GeminiModel {
  const env = process.env["GEMINI_MODEL"];
  return typeof env === "string" && (GEMINI_MODELS as readonly string[]).includes(env)
    ? (env as GeminiModel)
    : "gemini-3.1-flash-lite";
}

export async function getGeminiModel(): Promise<GeminiModel> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", GEMINI_MODEL_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    if (typeof value === "string" && (GEMINI_MODELS as readonly string[]).includes(value)) {
      return value as GeminiModel;
    }
    return envDefaultGeminiModel();
  } catch (error) {
    console.error("[app-state] não foi possível ler o modelo do Gemini (usando padrão)", error);
    return envDefaultGeminiModel();
  }
}

function envDefaultAnthropicModel(): AnthropicModel {
  const env = process.env["ANTHROPIC_MODEL"];
  return typeof env === "string" && (ANTHROPIC_MODELS as readonly string[]).includes(env)
    ? (env as AnthropicModel)
    : "claude-haiku-5-5";
}

export async function getAnthropicModel(): Promise<AnthropicModel> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", ANTHROPIC_MODEL_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    if (typeof value === "string" && (ANTHROPIC_MODELS as readonly string[]).includes(value)) {
      return value as AnthropicModel;
    }
    return envDefaultAnthropicModel();
  } catch (error) {
    console.error("[app-state] não foi possível ler o modelo do Claude (usando padrão)", error);
    return envDefaultAnthropicModel();
  }
}

export async function setAnthropicModel(model: AnthropicModel): Promise<{ savedAt: string }> {
  if (!(ANTHROPIC_MODELS as readonly string[]).includes(model)) {
    throw new Error(`Modelo do Claude inválido: ${model}`);
  }
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert({ key: ANTHROPIC_MODEL_KEY, value: model, updated_at: savedAt }, { onConflict: "key" });
  if (error) {
    console.error("[app-state] não foi possível gravar o modelo do Claude", error);
    throw new Error(`Não foi possível gravar o modelo do Claude: ${error.message}`);
  }
  return { savedAt };
}

export async function setGeminiModel(model: GeminiModel): Promise<{ savedAt: string }> {
  if (!(GEMINI_MODELS as readonly string[]).includes(model)) {
    throw new Error(`Modelo de Gemini inválido: ${model}`);
  }
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert({ key: GEMINI_MODEL_KEY, value: model, updated_at: savedAt }, { onConflict: "key" });
  if (error) {
    console.error("[app-state] não foi possível gravar o modelo do Gemini", error);
    throw new Error(`Não foi possível gravar o modelo do Gemini: ${error.message}`);
  }
  return { savedAt };
}

// `hashes` guarda o title_hash de cada lote enviado (id → hash), calculado na SUBMISSÃO,
// para o passo de COLETA (execução posterior do cron) gravar o cache com o hash correto
// mesmo que o título tenha mudado no meio-tempo.
type PendingAiBatch = {
  batchId: string;
  submittedAt: string;
  hashes: Record<string, string>;
  /** Preço (R$) por lote no envio (`lot_ai.eval_price`); ausente em batches antigos. */
  prices?: Record<string, number>;
};

/** Batch de avaliação da IA em andamento (para o cron coletar). null quando não há. */
export async function getPendingAiBatch(): Promise<PendingAiBatch | null> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_BATCH_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const v = value as Record<string, unknown>;
      if (typeof v["batchId"] === "string" && v["batchId"]) {
        const rawHashes = v["hashes"];
        const hashes: Record<string, string> = {};
        if (rawHashes && typeof rawHashes === "object" && !Array.isArray(rawHashes)) {
          for (const [k, hv] of Object.entries(rawHashes as Record<string, unknown>)) {
            if (typeof hv === "string") hashes[k] = hv;
          }
        }
        const rawPrices = v["prices"];
        const prices: Record<string, number> = {};
        if (rawPrices && typeof rawPrices === "object" && !Array.isArray(rawPrices)) {
          for (const [k, pv] of Object.entries(rawPrices as Record<string, unknown>)) {
            if (typeof pv === "number" && Number.isFinite(pv)) prices[k] = pv;
          }
        }
        return {
          batchId: v["batchId"],
          submittedAt: String(v["submittedAt"] ?? ""),
          hashes,
          prices,
        };
      }
    }
    return null;
  } catch (error) {
    console.error("[app-state] não foi possível ler o batch pendente", error);
    return null;
  }
}

export async function setPendingAiBatch(batch: PendingAiBatch | null): Promise<void> {
  if (batch === null) {
    const { error } = await db.from("app_state").delete().eq("key", AI_BATCH_KEY);
    if (error) console.error("[app-state] não foi possível limpar o batch pendente", error);
    return;
  }
  const { error } = await db
    .from("app_state")
    .upsert(
      { key: AI_BATCH_KEY, value: batch, updated_at: new Date().toISOString() },
      { onConflict: "key" },
    );
  if (error) {
    console.error("[app-state] não foi possível gravar o batch pendente", error);
    throw new Error(`Não foi possível gravar o batch pendente: ${error.message}`);
  }
}

// Batch da IDENTIFICAÇÃO simplificada (camada `lot_ident`), separado do de avaliação.
// `source` diz se a passada foi por título ou por capa, para a coleta gravar o `source`
// correto e o escalonamento título→capa funcionar.
type PendingAiIdentBatch = {
  batchId: string;
  submittedAt: string;
  hashes: Record<string, string>;
  source: "title" | "image";
};

/** Batch de identificação em andamento (para o cron coletar). null quando não há. */
export async function getPendingAiIdentBatch(): Promise<PendingAiIdentBatch | null> {
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_IDENT_BATCH_KEY)
      .maybeSingle();
    if (error) throw error;
    const value = data?.value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const v = value as Record<string, unknown>;
      if (typeof v["batchId"] === "string" && v["batchId"]) {
        const rawHashes = v["hashes"];
        const hashes: Record<string, string> = {};
        if (rawHashes && typeof rawHashes === "object" && !Array.isArray(rawHashes)) {
          for (const [k, hv] of Object.entries(rawHashes as Record<string, unknown>)) {
            if (typeof hv === "string") hashes[k] = hv;
          }
        }
        const source = v["source"] === "image" ? "image" : "title";
        return {
          batchId: v["batchId"],
          submittedAt: String(v["submittedAt"] ?? ""),
          hashes,
          source,
        };
      }
    }
    return null;
  } catch (error) {
    console.error("[app-state] não foi possível ler o batch de identificação pendente", error);
    return null;
  }
}

export async function setPendingAiIdentBatch(batch: PendingAiIdentBatch | null): Promise<void> {
  if (batch === null) {
    const { error } = await db.from("app_state").delete().eq("key", AI_IDENT_BATCH_KEY);
    if (error) console.error("[app-state] não foi possível limpar o batch de identificação", error);
    return;
  }
  const { error } = await db
    .from("app_state")
    .upsert(
      { key: AI_IDENT_BATCH_KEY, value: batch, updated_at: new Date().toISOString() },
      { onConflict: "key" },
    );
  if (error) {
    console.error("[app-state] não foi possível gravar o batch de identificação", error);
    throw new Error(`Não foi possível gravar o batch de identificação: ${error.message}`);
  }
}

// --- Painel de IA (v0.143.0) ---------------------------------------------------------------
const AI_PANEL_KEY = "ai_panel";
let aiPanelCache: { at: number; cfg: import("./ai-panel-config").PanelConfig } | null = null;
const AI_PANEL_TTL_MS = 30_000;

/** Configuração do painel de IA (blocos do prompt, correlação de condições, frete). Cache de 30s. */
export async function getAiPanelConfig(): Promise<import("./ai-panel-config").PanelConfig> {
  const { normalizePanelConfig } = await import("./ai-panel-config");
  if (aiPanelCache && Date.now() - aiPanelCache.at < AI_PANEL_TTL_MS) return aiPanelCache.cfg;
  try {
    const { data, error } = await db
      .from("app_state")
      .select("value")
      .eq("key", AI_PANEL_KEY)
      .maybeSingle();
    if (error) throw error;
    const cfg = normalizePanelConfig(data?.value);
    aiPanelCache = { at: Date.now(), cfg };
    return cfg;
  } catch (error) {
    console.error("[app-state] não foi possível ler o painel de IA (usando padrão)", error);
    return normalizePanelConfig(null);
  }
}

export async function setAiPanelConfig(
  raw: unknown,
): Promise<{ config: import("./ai-panel-config").PanelConfig; savedAt: string }> {
  const { normalizePanelConfig } = await import("./ai-panel-config");
  const config = normalizePanelConfig(raw);
  const savedAt = new Date().toISOString();
  const { error } = await db
    .from("app_state")
    .upsert({ key: AI_PANEL_KEY, value: config, updated_at: savedAt }, { onConflict: "key" });
  if (error) throw new Error(`Não foi possível salvar o painel de IA: ${error.message}`);
  aiPanelCache = { at: Date.now(), cfg: config };
  return { config, savedAt };
}
