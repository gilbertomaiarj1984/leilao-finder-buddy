import { parse, type HTMLElement } from "node-html-parser";

import { BAR_FORWARD_DAYS, BAR_HISTORY_DAYS } from "./day-bar";
import { publicFetch, BASE_URL } from "./leiloesbr-auth.server";
import {
  decodeHtmlEntities,
  extractArtist,
  extractStructuredArtist,
  isGenericArtist,
  isVinylTitle,
  looksNonVinyl,
  parseInfoLine,
  recentDayKeys,
  upcomingDayKeys,
  type VinylLot,
} from "./vinyl-parse";

// Hex de "Discos de Vinil". Até o fim de 2026-10 era "Disco de vinil" (446973636F2064652076696E696C);
// o site renomeou a categoria (plural, V maiúsculo) e o `tp=` antigo passou a devolver "Nenhum" (0 lotes).
export const VINYL_CATEGORY = "|446973636F732064652056696E696C|";

// Categoria "Música" (hex da string em latin1: "Música"). Casas como a Ana Mello não têm a
// categoria "Disco de Vinil": os LPs ficam soltos ali, misturados com CD/DVD/K7 (v0.152.0).
const MUSIC_CATEGORY = "|4DFA73696361|";

// Categoria "Colecionismo" (hex latin1). O Acervo do Garimpeiro (leilão 66561, 116+ LPs) cadastra os
// discos AQUI — não está nas galerias de "Discos de Vinil" nem de "Música", então nenhuma varredura
// o via (v0.185.4). A categoria é geral (158 casas, 98 fora das duas listas de vinil), então não
// varremos galeria por galeria: busca textual dentro dela (`COLLECTIBLES_QUERIES`) + `isVinylTitle`.
const COLLECTIBLES_CATEGORY = "|436F6C6563696F6E69736D6F|";
const COLLECTIBLES_QUERIES = ["vinil", "disco"] as const;
const SEARCH_GALLERY_PREFIX = "busca:";

const PER_PAGE = 126;

export const WINDOW_DAYS = 5; // quantos dias de leilões trazer (hoje + próximos)

// Retenção de `lots`: `HISTORY_DAYS` dias para trás (histórico já capturado, nunca re-varrido) e
// até `FORWARD_DAYS` dias à frente (hoje + 14). Os 5 primeiros dias (`WINDOW_DAYS`) são varridos
// 4×/dia; os dias `WINDOW_DAYS`..`FORWARD_DAYS - 1` só 1×/dia (`refresh-extended.yml`).
const HISTORY_DAYS = BAR_HISTORY_DAYS;
const FORWARD_DAYS = BAR_FORWARD_DAYS;

/** Dias (offset em relação a hoje, em horário de São Paulo) → dayKey `YYYY-MM-DD`. */
export function dayKeyAt(offset: number): string {
  const back = offset < 0 ? recentDayKeys(-offset + 1) : upcomingDayKeys(offset + 1);
  return back[back.length - 1]!;
}

export const MAX_PAGES = 150; // teto de páginas por varredura (janela maior = mais páginas)

// Orçamento de tempo por chamada chunked (`chunk`/`galleryscan`) — o cron chama com
// `curl --max-time 120`; estourar derruba a run inteira (`set -e`). Ver `listingFetch`.
const CHUNK_BUDGET_MS = 75_000;

// Cache/merge em memória: GARANTE a lista mesmo que o banco esteja indisponível
// (ex.: migração ainda não aplicada). O banco é usado como camada durável quando
// disponível — a UI nunca fica vazia por causa do banco.
let memCache: { at: number; days: string[]; lots: VinylLot[]; updatedAt: string | null } | null =
  null;

// TTL curto para pular a releitura da tabela `lots` (janela inteira) quando o mesmo
// processo atende chamadas em sequência rápida — é o caso do laço do cron
// (`aieval`/`aiident`/`market` chamam `scrapeVinylLots(false)` a cada iteração) e de
// navegação normal no app. Reduz consultas ao Postgres sem mudar o resultado visível
// (a mesma janela não muda de um segundo para o outro). Best-effort: se o cache em
// memória estiver vazio (ex.: logo após um restart), cai no caminho normal de sempre.
const SNAPSHOT_TTL_MS = 30_000;

function listUrl(page: number): string {
  const params = new URLSearchParams({
    pesquisa: "",
    op: "3",
    v: String(PER_PAGE),
    b: "0",
    pag: String(page),
  });
  return `${BASE_URL}/busca_andamento.asp?${params.toString()}&tp=${VINYL_CATEGORY}`;
}

// Limite de taxa da listagem (`busca_andamento.asp`) — CONFIRMADO em produção (v0.85.2,
// `step=pagedebug`): a partir da 3ª requisição em sequência o IIS da LeilõesBR responde
// HTTP 200 com corpo VAZIO (0 bytes, em ~5ms) em vez da página. Como o status é 200, nada
// lançava e o `parseCards` simplesmente não achava card nenhum — a varredura geral rendia
// só 1-2 páginas por chamada e o resto sumia em silêncio (casa "Miss leilões" inteira
// ausente, Flavia Santos só aparecia via galeria, etc.). Com 2s E com 0,8s de intervalo
// entre requisições, todas as páginas vieram completas (81-85 e 74-80, 126 lotes cada, os
// 96 da Miss nas páginas 79-80) — usamos 1s, com folga sobre o mínimo testado.
// Toda busca da listagem passa por aqui: fila única (serializa chamadas concorrentes do
// mesmo processo — cron + botão "Atualizar tudo"), intervalo mínimo entre requisições e
// nova tentativa com espera maior quando o corpo vier vazio.
const LISTING_MIN_GAP_MS = 1000;

const LISTING_EMPTY_BACKOFF_MS = [4000, 8000];

let lastListingAt = 0;

let listingQueue: Promise<unknown> = Promise.resolve();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listingFetchNow(url: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const wait = lastListingAt + LISTING_MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    let html: string;
    try {
      html = await publicFetch(url, {});
    } finally {
      lastListingAt = Date.now();
    }
    if (html.trim()) return html;
    const backoff = LISTING_EMPTY_BACKOFF_MS[attempt];
    if (backoff === undefined) {
      throw new Error("LeilõesBR devolveu página vazia (limite de taxa)");
    }
    await sleep(backoff);
  }
}

function listingFetch(url: string): Promise<string> {
  const run = () => listingFetchNow(url);
  const result = listingQueue.then(run, run);
  listingQueue = result.catch(() => undefined);
  return result;
}

// A varredura geral é pública: buscamos deslogados para evitar o 500 intermitente
// que o site devolve em sessões autenticadas sob carga. O login fica só para a vigia.
export async function fetchPage(page: number): Promise<string> {
  return await listingFetch(listUrl(page));
}

function absolute(href: string | undefined): string {
  if (!href) return BASE_URL;
  if (/^https?:/i.test(href)) return href;
  return `${BASE_URL}/${href.replace(/^\//, "")}`;
}

export function parseCard(card: HTMLElement): VinylLot | null {
  const link = card.querySelector('a[href*="abre_catalogo.asp"]');
  const href = link?.getAttribute("href");
  if (!href) return null;

  const titleAnchor = card.querySelector(".product-title a[title]");
  const title = decodeHtmlEntities(
    titleAnchor?.getAttribute("title") ?? card.querySelector("h3")?.text ?? "",
  );
  if (!title) return null;

  const infoNodes = card.querySelectorAll(".mostbidded__info");
  const info = parseInfoLine(infoNodes[0]?.text ?? "");
  if (!info) return null;

  const houseAnchor = infoNodes[infoNodes.length - 1]?.querySelector("a");
  const idMatch = href.match(/\|(\d+)\|(\d+)/);

  // The site emits an unclosed <span> inside the favourite button, so the DOM
  // subtree with the watch anchor is unreliable — read it from the raw markup.
  const raw = card.outerHTML;
  const watchData = (raw.match(/data-watch="([^"]+)"/)?.[1] ?? "").split(",");
  const watched = /class="[^"]*\bwatch\b[^"]*\bativo\b[^"]*"/.test(raw);

  // Número do lote exibido: tenta o atributo title="Lote-XXX"; senão o padrão
  // "Lote:<b>NN</b>" (usado nos cards); por fim, o texto do próprio título.
  const rawFlat = raw.replace(/\s+/g, " ");
  const lote = (
    raw.match(/title="Lote-?\s*([^"]+)"/i)?.[1] ??
    rawFlat.match(/lote\s*:?\s*<b[^>]*>\s*([0-9]+[a-zA-Z]?)/i)?.[1] ??
    title.match(/\blote\s*n?[ºo°]?\s*[:.-]?\s*([0-9]+[a-zA-Z]?)/i)?.[1] ??
    ""
  )
    .replace(/\s+/g, " ")
    .trim();

  return {
    id: idMatch ? `${idMatch[1]}-${idMatch[2]}` : href,
    idPeca: watchData[0]?.trim() || (idMatch?.[2] ?? ""),
    idLeilao: watchData[2]?.trim() || (idMatch?.[1] ?? ""),
    base: watchData[3]?.trim() || "0",
    lote,
    watched,

    title,
    url: absolute(href),
    image: card.querySelector("img")?.getAttribute("src") ?? null,
    price: (card.querySelector(".venda-price")?.text ?? "").trim(),
    dayKey: info.dayKey,
    time: info.time,
    uf: (card.querySelector(".pesq-uf")?.text ?? "").trim(),
    house: (houseAnchor?.text ?? "Casa não informada").trim(),
    houseUrl: absolute(houseAnchor?.getAttribute("href") ?? undefined),
    artist: extractArtist(title),
  };
}

export function parseCards(html: string): VinylLot[] {
  const root = parse(html);
  return root
    .querySelectorAll(".mostbidded .product")
    .map(parseCard)
    .filter((lot): lot is VinylLot => lot !== null);
}

export function lastPage(html: string): number {
  const pages = [...html.matchAll(/pag=(\d+)/g)].map((m) => Number(m[1]));
  return pages.length ? Math.max(...pages) : 1;
}

function sortLots(lots: VinylLot[]): VinylLot[] {
  return lots.sort(
    (a, b) =>
      a.dayKey.localeCompare(b.dayKey) ||
      a.house.localeCompare(b.house, "pt-BR") ||
      a.title.localeCompare(b.title, "pt-BR"),
  );
}

/**
 * Percorre as páginas (op=3) coletando lotes de vinil que passem em `keep`, até
 * `MAX_PAGES` ou o fim da listagem.
 *
 * ⚠️ NÃO paramos mais cedo ao achar uma página cujo dia mínimo já passou de
 * `stopDay` — a suposição de que a ordenação das páginas é estritamente
 * monotônica por data (comentário antigo: "os dias mais próximos ficam nas
 * ÚLTIMAS páginas") não se sustenta na prática. Achado real (2026-09-21): o dia
 * 24/9 aparecia com 0 lotes na ferramenta enquanto 21/22/23/25 tinham centenas
 * cada, e casas confirmadas com lotes reais de vinil nesse dia ("Peça Única
 * Colecionismo", "Livros Universo") simplesmente não apareciam. Causa: leilões
 * ficam intercalados na listagem (não ordenados só por data), então uma página
 * com `minDay > stopDay` não garante que TODAS as páginas seguintes também
 * estejam fora da janela — só que aquela página específica está. Parar ali
 * pulava para sempre as páginas restantes (nunca escaneadas), mesmo que
 * contivessem dias dentro da janela. `MAX_PAGES` (150) já é a proteção contra
 * varredura descontrolada; o filtro por `dayKey`/`keep` por item continua
 * sendo quem decide o que entra, não mais um corte por página.
 */
async function scrapePages(keep: (lot: VinylLot) => boolean): Promise<VinylLot[]> {
  const firstHtml = await fetchPage(1);
  const total = lastPage(firstHtml);
  const byId = new Map<string, VinylLot>();
  let scanned = 0;
  for (let page = total; page >= 1 && scanned < MAX_PAGES; page -= 1) {
    scanned += 1;
    let html: string;
    try {
      html = await fetchPage(page);
    } catch {
      continue;
    }
    const lots = parseCards(html);
    if (!lots.length) continue;
    for (const lot of lots) {
      if (looksNonVinyl(lot.title)) continue;
      if (keep(lot)) byId.set(lot.id, lot);
    }
  }
  return [...byId.values()];
}

// `tp` é passado CRU (sem URL-encode dos `|`) igual ao resto do arquivo — é assim que o
// próprio site usa (ex.: VINYL_CATEGORY acima); `null` = sem filtro de categoria nenhum.
// `ga` (opcional) filtra por uma "galeria" (casa) específica pelo código numérico que
// `listGalleries` devolve — ver `busca_andamento.asp?ga=<código>` (achado pelo usuário).
export function listUrlSearch(
  page: number,
  pesquisa: string,
  tp: string | null,
  ga?: string,
): string {
  const params = new URLSearchParams({
    pesquisa,
    op: "3",
    v: String(PER_PAGE),
    b: "0",
    pag: String(page),
  });
  let url = `${BASE_URL}/busca_andamento.asp?${params.toString()}`;
  if (tp) url += `&tp=${tp}`;
  if (ga) url += `&ga=${ga}`;
  return url;
}

export async function fetchPageSearch(
  page: number,
  pesquisa: string,
  tp: string | null,
  ga?: string,
): Promise<string> {
  return await listingFetch(listUrlSearch(page, pesquisa, tp, ga));
}

type GalleryEntry = { code: string; name: string; count: number | null };

/** Junta listas de galerias sem repetir código (a ordem da 1ª lista vem primeiro). */
export function mergeGalleries(...lists: GalleryEntry[][]): GalleryEntry[] {
  const seen = new Set<string>();
  const merged: GalleryEntry[] = [];
  for (const list of lists) {
    for (const gallery of list) {
      if (seen.has(gallery.code)) continue;
      seen.add(gallery.code);
      merged.push(gallery);
    }
  }
  return merged;
}

/**
 * Diagnóstico (Fase 1 da investigação de descoberta por "galeria" — ver
 * docs/arquivo/pendencias-resolvidas.md): busca a página 1 de `busca_andamento.asp`
 * (categoria `tp` opcional, `null` = sem filtro) e tenta extrair a seção "GALERIAS" — lista
 * de casas com um código `ga=<n>` que filtra `busca_andamento.asp?ga=<n>[&tp=...]` só pra
 * aquela casa (achado pelo usuário navegando manualmente). A estrutura EXATA do HTML nunca
 * foi inspecionada por código neste ambiente (sem rede pros sites de leilão) — tentamos um
 * padrão plausível (checkbox com `value` numérico + texto próximo) e SEMPRE devolvemos
 * também um trecho do HTML bruto ao redor da palavra "galeria" como `rawSnippet`, pra
 * confirmar/ajustar o parser com dado real de produção em vez de achismo, igual ao espírito
 * de `findLotRawCard`. Não persiste nada.
 */
export async function listGalleries(
  tp: string | null = VINYL_CATEGORY,
): Promise<{ tp: string | null; galleries: GalleryEntry[]; rawSnippet: string | null }> {
  const html = await fetchPageSearch(1, "", tp);
  const root = parse(html);

  // Estrutura confirmada rodando step=galleries em produção (v0.69.35): um <ul
  // id="comboGalerias"> com um <li> por galeria, cada um com um checkbox
  // (`input.ga[value]`, o código de `ga=<código>`) e um <label> com o nome — em <div>s
  // irmãos, não aninhados um dentro do outro (por isso a heurística por regex anterior,
  // que só olhava o texto logo após o checkbox, sempre batia em espaço em branco e
  // descartava todas as galerias).
  // Sem vírgula/união no seletor (evita depender de suporte incerto no parser) —
  // tenta pelo id do <ul> confirmado e cai para a classe do <li> como reforço.
  const items = root.querySelectorAll("#comboGalerias li");
  if (items.length === 0) items.push(...root.querySelectorAll(".lista-subcats-item"));

  const galleries: GalleryEntry[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const code = item.querySelector('input[type="checkbox"][value]')?.getAttribute("value");
    if (!code || seen.has(code)) continue;
    const raw = decodeHtmlEntities(item.querySelector("label")?.text?.trim() ?? "");
    if (!raw) continue;
    const countMatch = raw.match(/\((\d+)\)\s*$/);
    seen.add(code);
    galleries.push({
      code,
      name: countMatch ? raw.slice(0, countMatch.index).trim() : raw,
      count: countMatch ? Number(countMatch[1]) : null,
    });
  }

  const galleryIdx = html.search(/galeria/i);
  const rawSnippet = galleryIdx >= 0 ? html.slice(galleryIdx, galleryIdx + 8000) : null;

  return { tp, galleries, rawSnippet };
}

/**
 * Fase 2 da descoberta por galeria: pagina `busca_andamento.asp?ga=<código>` (SEM travar
 * `tp=` de categoria) usando o mesmo `fetchPageSearch`/`parseCards` da listagem geral — ou
 * seja, os `VinylLot`s vêm já completos (`dayKey`, `image`, `price`, `artist`...), sem
 * depender de `fetchCatalogData` (que não tem esses campos, só serve pra ENRIQUECER lotes já
 * conhecidos com nº de lote/dados de venda). Sidesteps o gap de categorização que motivou
 * toda a investigação: como não filtramos por `tp=`, um item da galeria aparece aqui mesmo
 * que a LeilõesBR não o marque como "Disco de Vinil".
 *
 * ⚠️ Por isso NÃO dá pra usar `looksNonVinyl` aqui (é uma lista de BLOQUEIO — permite por
 * padrão, só rejeita o que bate um termo ruim conhecido; funciona em `scrapeVinylChunk`
 * porque lá a categoria `tp=` já GARANTE vinil antes do filtro de título entrar em jogo). Sem
 * essa garantia, uma casa com leilão 100% fora de vinil (ex.: "LEILÃO ANTIGUIDADES" só com
 * miniatura/joia/porcelana/relógio) tinha itens colando na varredura só por não bater em
 * nenhum termo da lista de bloqueio — achado do usuário (2026-09-22): leilão inteiro sem
 * NENHUMA categoria de disco no catálogo da própria casa, mas apareceu aqui mesmo assim.
 * Usamos `isVinylTitle` (exige palavra de vinil no título) em vez disso — mais restritivo,
 * mas correto pra uma fonte sem confirmação de categoria da plataforma.
 */
type GalleryScanStats = {
  code: string;
  name: string;
  pages: number;
  scanned: number;
  truncated: boolean;
  cards: number;
  kept: number;
  failedPages: string[];
  emptyPages: number[];
};

type ListingPass = {
  tp: string | null;
  pesquisa?: string;
  ga?: string;
  accept: (title: string) => boolean;
};

/** Acumulador de uma varredura de listagem (uma ou mais passadas). */
type ScanAcc = {
  byId: Map<string, VinylLot>;
  failedPages: string[];
  emptyPages: number[];
  pages: number;
  cards: number;
  scanned: number;
  truncated: boolean;
};

function newScanAcc(): ScanAcc {
  return {
    byId: new Map(),
    failedPages: [],
    emptyPages: [],
    pages: 0,
    cards: 0,
    scanned: 0,
    truncated: false,
  };
}

function accStats(acc: ScanAcc): Omit<GalleryScanStats, "code" | "name"> {
  return {
    pages: acc.pages,
    scanned: acc.scanned,
    truncated: acc.truncated,
    cards: acc.cards,
    kept: acc.byId.size,
    failedPages: acc.failedPages,
    emptyPages: acc.emptyPages,
  };
}

/**
 * Uma passada sobre a listagem (`busca_andamento.asp`): lê da ÚLTIMA página pra trás (a listagem
 * vem do dia mais distante pro mais próximo), guarda os cards da janela que `pass.accept` aceita
 * e para depois de 2 páginas SEGUIDAS inteiras além da janela. `deadline` corta de vez.
 */
async function scanListingPass(
  acc: ScanAcc,
  pass: ListingPass,
  range: { start: string; end: string },
  deadline: number,
): Promise<void> {
  const pesquisa = pass.pesquisa ?? "";
  const firstHtml = await fetchPageSearch(1, pesquisa, pass.tp, pass.ga);
  const total = lastPage(firstHtml);
  acc.pages = Math.max(acc.pages, total);
  let beyondStreak = 0;
  for (let page = total, done = 0; page >= 1 && done < MAX_PAGES; page -= 1, done += 1) {
    if (page < total && Date.now() > deadline) {
      acc.truncated = true;
      break;
    }
    acc.scanned += 1;
    let html: string;
    try {
      html = page === 1 ? firstHtml : await fetchPageSearch(page, pesquisa, pass.tp, pass.ga);
    } catch (error) {
      acc.failedPages.push(`${page}: ${(error as Error)?.message ?? "falha"}`);
      continue;
    }
    const lots = parseCards(html);
    if (!lots.length) acc.emptyPages.push(page);
    acc.cards += lots.length;
    beyondStreak = lots.length && lots.every((l) => l.dayKey > range.end) ? beyondStreak + 1 : 0;
    if (beyondStreak >= 2) break;
    for (const lot of lots) {
      if (lot.dayKey < range.start || lot.dayKey > range.end) continue;
      if (!pass.accept(lot.title)) continue;
      acc.byId.set(lot.id, lot);
    }
  }
}

function scanWindow(): { start: string; end: string } {
  const days = upcomingDayKeys(WINDOW_DAYS);
  return { start: days[0]!, end: days[days.length - 1]! };
}

async function listGalleryAuctions(
  galleryCode: string,
  deadline = Number.POSITIVE_INFINITY,
  scope: { core: boolean; music: boolean } = { core: true, music: false },
): Promise<{ lots: VinylLot[]; stats: Omit<GalleryScanStats, "code" | "name"> }> {
  // Duas passadas por galeria (v0.128.1):
  //  1. COM `tp=` da categoria "Disco de Vinil" travado — é o que o filtro do site mostra, então
  //     todo lote já é vinil e só descartamos CD/DVD/K7 (`looksNonVinyl`, permissivo). Cobre casas
  //     generalistas (Alberto Lopes, Das Antigas…) cujos títulos não citam LP/vinil/disco e
  //     eram descartados pelo filtro estrito (centenas de lotes sumiam).
  //  2. SEM `tp=` (como antes) com `isVinylTitle` (estrito) — pega o que a casa vende como disco
  //     mas a LeilõesBR não categoriza como "Disco de Vinil" (ex.: Abreu Colecionismo).
  //  1b. COM `tp=` "Música" + `isVinylTitle` (v0.152.0): casas sem categoria de vinil que põem os
  //     LPs em "Música" junto com CD/DVD/K7 (Ana Mello). Poucas páginas (só música da casa), por
  //     isso roda antes da passada 2, que varre a galeria inteira.
  // Sem `tp=` uma galeria generalista pode ter dezenas de páginas e, com o intervalo obrigatório
  // entre requisições (`listingFetch`), cada uma custa ~3-4s. `deadline` corta de vez se o
  // orçamento do bloco (`scanGalleries`) estourar — a passada 1 (a que importa) roda primeiro.
  const passes: ListingPass[] = [
    { tp: VINYL_CATEGORY, ga: galleryCode, accept: (title) => !looksNonVinyl(title) },
    { tp: MUSIC_CATEGORY, ga: galleryCode, accept: isVinylTitle },
    { tp: null, ga: galleryCode, accept: isVinylTitle },
  ];
  // `scope.music`: só a casa que aparece na lista de "Música" roda a passada de Música (as demais,
  // ex.: Abreu, gastariam orçamento de tempo à toa e cortariam a passada 2). `scope.core`: só a casa
  // que aparece na lista de "Discos de Vinil" roda as outras passadas — quem só está em Música tem
  // os LPs lá, e a passada 2 varreria o acervo inteiro à toa.
  const active = passes.filter((p) => (p.tp === MUSIC_CATEGORY ? scope.music : scope.core));
  const acc = newScanAcc();
  const range = scanWindow();
  for (const pass of active) {
    if (acc.truncated) break;
    await scanListingPass(acc, pass, range, deadline);
  }
  return { lots: [...acc.byId.values()], stats: accStats(acc) };
}

/**
 * "Galeria virtual" de busca textual na categoria Colecionismo (v0.185.4): casas que cadastram os
 * LPs ali (Acervo do Garimpeiro) não aparecem em nenhuma lista de galerias de vinil. Filtro
 * estrito por título (`isVinylTitle`), pois a categoria é geral.
 */
async function listCollectiblesSearch(
  query: string,
  deadline: number,
): Promise<{ lots: VinylLot[]; stats: Omit<GalleryScanStats, "code" | "name"> }> {
  const acc = newScanAcc();
  await scanListingPass(
    acc,
    { tp: COLLECTIBLES_CATEGORY, pesquisa: query, accept: isVinylTitle },
    scanWindow(),
    deadline,
  );
  return { lots: [...acc.byId.values()], stats: accStats(acc) };
}

/**
 * Fila de galerias ESTÁVEL entre as chamadas do cursor (`offset`) do `galleryscan` (v0.214.2).
 * Antes cada chamada relia a lista de galerias do site, e a lista vem às vezes incompleta (medido em
 * produção: 16, 39 e 31 galerias em chamadas seguidas da MESMA rodada). Como o cursor é uma posição
 * na lista, o deslocamento fazia o início da lista (ex.: Acervo do Garimpeiro, a 1ª em ordem de código)
 * ser pulado e a casa ficava sem lotes no banco. Agora: no `offset` 0 (ou cache vencido) a lista é lida
 * duas vezes e unida com o que já se conhecia (cache de 12 h), ordenada por código; as demais chamadas
 * reaproveitam essa mesma fila.
 */
const GALLERY_QUEUE_TTL_MS = 3 * 60 * 60 * 1000;
const GALLERY_QUEUE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
type GalleryQueue = {
  at: number;
  vinil: GalleryEntry[];
  music: GalleryEntry[];
};
const galleryQueueCache = new Map<string, GalleryQueue>();

/** Une listas de galerias e ordena por código (numérico), para a posição de cada casa não mudar. */
export function stableGalleryOrder(...lists: GalleryEntry[][]): GalleryEntry[] {
  return mergeGalleries(...lists).sort((a, b) => {
    const na = Number(a.code);
    const nb = Number(b.code);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.code.localeCompare(b.code);
  });
}

async function galleryQueue(
  key: string,
  offset: number,
  fetchFresh: () => Promise<{ vinil: GalleryEntry[]; music: GalleryEntry[] }>,
  collectibles: GalleryEntry[],
): Promise<{ galleries: GalleryEntry[]; vinylCodes: Set<string>; musicCodes: Set<string> }> {
  const now = Date.now();
  let queue = galleryQueueCache.get(key);
  if (offset <= 0 || !queue || now - queue.at > GALLERY_QUEUE_TTL_MS) {
    const previous = queue && now - queue.at < GALLERY_QUEUE_MAX_AGE_MS ? queue : null;
    const first = await fetchFresh();
    const second = await fetchFresh();
    queue = {
      at: now,
      vinil: stableGalleryOrder(first.vinil, second.vinil, previous?.vinil ?? []),
      music: stableGalleryOrder(first.music, second.music, previous?.music ?? []),
    };
    galleryQueueCache.set(key, queue);
  }
  return {
    galleries: mergeGalleries(stableGalleryOrder(queue.vinil, queue.music), collectibles),
    vinylCodes: new Set(queue.vinil.map((g) => g.code)),
    musicCodes: new Set(queue.music.map((g) => g.code)),
  };
}

/**
 * `step=galleryscan`: varre as galerias devolvidas por `listGalleries(tp)` em blocos (cursor
 * `offset` no servidor, `count` galerias por chamada, mesmo padrão chunked de
 * `scrapeVinylChunk`/`enrichMissingLotes`, pra caber no tempo do request). Pra cada galeria do
 * bloco chama `listGalleryAuctions` e acumula os lotes achados; persiste tudo do bloco de uma
 * vez (`persistLots`, merge/upsert de sempre — nunca apaga o que não veio nesta rodada).
 */
export async function scanGalleries(
  offset: number,
  count: number,
  tp: string | null = VINYL_CATEGORY,
): Promise<{
  total: number;
  nextOffset: number | null;
  done: boolean;
  scraped: number;
  persisted: boolean;
  galleries: GalleryScanStats[];
}> {
  // Na varredura padrão (categoria vinil) as galerias vêm da união "Disco de Vinil" + "Música":
  // casa sem nenhum lote categorizado como vinil (Ana Mello) só aparece na lista de "Música".
  const withMusic = tp === VINYL_CATEGORY;
  // Buscas textuais em Colecionismo entram como "galerias virtuais" no fim da fila (v0.185.4): o
  // cursor e o orçamento de tempo valem pra elas como pra qualquer casa. Só na varredura padrão.
  const collectibles: GalleryEntry[] = withMusic
    ? COLLECTIBLES_QUERIES.map((q) => ({
        code: `${SEARCH_GALLERY_PREFIX}${q}`,
        name: `Colecionismo (busca: ${q})`,
        count: null,
      }))
    : [];
  const fetchFresh = async () => {
    const vinil = (await listGalleries(tp)).galleries;
    const music = withMusic ? (await listGalleries(MUSIC_CATEGORY)).galleries : [];
    return { vinil, music };
  };
  const { galleries, vinylCodes, musicCodes } = await galleryQueue(
    String(tp),
    offset,
    fetchFresh,
    collectibles,
  );
  const total = galleries.length;
  const start = Math.max(0, offset);
  const batch = galleries.slice(start, start + count);
  // Orçamento de tempo (v0.85.2, ver `listingFetch`/`CHUNK_BUDGET_MS`): só começa uma
  // galeria nova se ainda sobra orçamento (a 1ª sempre roda, pra garantir progresso), e
  // `listGalleryAuctions` corta de vez perto do limite do `curl` do cron. O cursor
  // (`nextOffset`) avança só pelo que foi de fato processado.
  const started = Date.now();
  const hardDeadline = started + CHUNK_BUDGET_MS;
  let processed = 0;

  const byId = new Map<string, VinylLot>();
  // Estatística por galeria na resposta (v0.85.1): antes o log do cron só mostrava o total
  // do bloco, sem como saber QUAL casa rendeu 0 nem por quê (página falhou x veio vazia x
  // filtro descartou).
  const stats: GalleryScanStats[] = [];
  for (const gallery of batch) {
    if (processed > 0 && Date.now() - started > CHUNK_BUDGET_MS * 0.6) break;
    processed += 1;
    try {
      const { lots, stats: s } = gallery.code.startsWith(SEARCH_GALLERY_PREFIX)
        ? await listCollectiblesSearch(
            gallery.code.slice(SEARCH_GALLERY_PREFIX.length),
            hardDeadline,
          )
        : await listGalleryAuctions(gallery.code, hardDeadline, {
            core: !withMusic || vinylCodes.has(gallery.code),
            music: musicCodes.has(gallery.code),
          });
      stats.push({ code: gallery.code, name: gallery.name, ...s });
      for (const lot of lots) {
        byId.set(lot.id, lot);
      }
    } catch (error) {
      console.error("[leiloesbr] falha ao varrer galeria", gallery.code, gallery.name, error);
    }
  }

  const fresh = [...byId.values()];
  let persisted = true;
  if (fresh.length) {
    try {
      await fillArtists(fresh);
      await persistLots(fresh);
    } catch (error) {
      console.error("[leiloesbr] não foi possível persistir o bloco de galerias", error);
      persisted = false;
    }
  }

  const nextStart = start + processed;
  const done = nextStart >= total;
  const nextOffset = done ? null : nextStart;
  return { total, nextOffset, done, scraped: fresh.length, persisted, galleries: stats };
}

/** Faz upsert dos lotes no banco e registra os leilões vistos (best-effort). */
// ⚠️ O upsert de `lots` abaixo NÃO tem try/catch ao redor de si — propositalmente.
// `db.from(...).upsert(...)` (o shim em `db-query.server.ts`) NUNCA lança:
// erros do Postgres (ex.: DATABASE_URL ausente, conexão recusada) viram
// `{ data: null, error }` normalmente. Sem checar `error` e relançar, essa falha
// desaparecia em silêncio — a call resolvia como se tivesse gravado, `scrapeVinylChunk`/
// `enrichMissingLotes` reportavam sucesso (`persisted: true`) e o site foi perdendo lotes
// sem log nenhum (achado v0.69.28, ver docs/arquivo/pendencias-resolvidas.md). Deixamos
// propagar para os `try/catch` dos chamadores (que já existem e alimentam `persisted`).
async function persistLots(fresh: VinylLot[]): Promise<void> {
  if (!fresh.length) return;
  const { db } = await import("@/lib/db-client.server");
  // Lotes excluídos manualmente pelo usuário nunca voltam (ver lot-exclusion.server.ts) —
  // best-effort: getExcludedLotIds nunca lança, um erro aqui só falha em não filtrar nada.
  const { getExcludedLotIds } = await import("./lot-exclusion.server");
  const excludedIds = await getExcludedLotIds();
  const keep = fresh.filter((lot) => !excludedIds.has(lot.id));
  if (!keep.length) return;
  const nowIso = new Date().toISOString();
  const rows = keep.map((lot) => ({
    id: lot.id,
    id_leilao: lot.idLeilao,
    id_peca: lot.idPeca,
    base: lot.base,
    lote: lot.lote,
    title: lot.title,
    url: lot.url,
    image: lot.image,
    price: lot.price,
    day_key: lot.dayKey,
    start_time: lot.time,
    uf: lot.uf,
    house: lot.house,
    house_url: lot.houseUrl,
    artist: lot.artist,
    last_seen_at: nowIso,
    updated_at: nowIso,
  }));
  // Upsert por id: atualiza preço/campos dos lotes que ainda estão no site e
  // ACRESCENTA os novos, sem apagar os que já não aparecem (merge durável).
  // `lote`: a listagem geral não traz o nº do lote (o `enrich` preenche depois); uma varredura não
  // pode zerar o que já foi preenchido, por isso o valor vazio não sobrescreve.
  const { error } = await db.from("lots").upsert(rows, { onConflict: "id", keepIfEmpty: ["lote"] });
  if (error) throw error;
  try {
    const { recordAuctions } = await import("./leiloesbr-auctions.server");
    await recordAuctions(keep);
  } catch (error) {
    console.error("[leiloesbr] não foi possível salvar o histórico de leilões", error);
  }
}

/**
 * Remove do banco os lotes fora da janela de retenção (`HISTORY_DAYS` para trás,
 * `FORWARD_DAYS` à frente) — os dias passados são mantidos como histórico.
 */
async function pruneOutOfWindow(): Promise<void> {
  try {
    const { db } = await import("@/lib/db-client.server");
    const keepFrom = dayKeyAt(-HISTORY_DAYS);
    // Só o lado do PASSADO: as varreduras nunca gravam além de `FORWARD_DAYS`, então um lote
    // futuro em `lots` é de vigiado/lance da conta (`ensureAccountLotStubs`) — apagá-lo levaria a
    // nota da IA junto (CASCADE). Ele sai pelo lado do passado quando o leilão já foi.
    await db.from("lots").delete().lt("day_key", keepFrom);
  } catch (error) {
    console.error("[leiloesbr] não foi possível limpar lotes fora da janela", error);
  }
}

/**
 * Lotes já gravados de um intervalo de dias (só banco, sem varrer o site) — alimenta as
 * páginas de histórico/futuro da barra de dias. Limitado à janela de retenção.
 */
export async function readLotsRange(
  from: string,
  to: string,
  /** Não corta em hoje+14: inclui lotes da conta (vigia/lance) gravados além da janela. */
  beyondWindow = false,
): Promise<VinylLot[]> {
  const keepFrom = dayKeyAt(-HISTORY_DAYS);
  const keepTo = dayKeyAt(FORWARD_DAYS - 1);
  const start = from < keepFrom ? keepFrom : from;
  const end = !beyondWindow && to > keepTo ? keepTo : to;
  if (start > end) return [];
  return await readLots(start, end);
}

type LotRow = {
  id: string;
  id_leilao: string;
  id_peca: string;
  base: string;
  lote: string;
  title: string;
  url: string;
  image: string | null;
  price: string;
  day_key: string;
  start_time: string;
  uf: string;
  house: string;
  house_url: string;
  artist: string;
};

export function rowToLot(row: LotRow): VinylLot {
  return {
    id: row.id,
    idPeca: row.id_peca,
    idLeilao: row.id_leilao,
    base: row.base,
    lote: row.lote,
    watched: false, // a vigia é sobreposta na UI a partir de listWatched
    title: row.title,
    url: row.url,
    image: row.image,
    price: row.price,
    dayKey: row.day_key,
    time: row.start_time,
    uf: row.uf,
    house: row.house,
    houseUrl: row.house_url,
    // Artista gravado por uma versão anterior do `extractArtist` pode ser lixo (ex.: título-ficha
    // "Álbum: X | Código: … | Artista(s): [`Y`]" gravou "X | Código") — rederiva do título na
    // leitura quando o gravado é genérico, sem esperar a próxima varredura regravar o lote.
    // O campo rotulado "Artista(s):" do título é fonte forte: vale mesmo sobre um artista gravado
    // não-genérico (o NOME DO ÁLBUM gravado como artista, ex.: "Pé No Chão" em vez de Beth Carvalho).
    artist:
      extractStructuredArtist(row.title) ||
      (isGenericArtist(row.artist) ? extractArtist(row.title) || row.artist : row.artist),
  };
}

const LOT_COLUMNS =
  "id, id_leilao, id_peca, base, lote, title, url, image, price, day_key, start_time, uf, house, house_url, artist";

/**
 * Instante da última atualização dos lotes da janela = maior `updated_at` no banco
 * (o trigger `update_lots_updated_at` toca a coluna a cada upsert). Best-effort:
 * retorna null quando o banco está indisponível (aí o cliente cai no cache em memória).
 */
async function latestUpdatedAt(windowStart: string, windowEnd: string): Promise<string | null> {
  try {
    const { db } = await import("@/lib/db-client.server");
    const { data } = await db
      .from("lots")
      .select("updated_at")
      .gte("day_key", windowStart)
      .lte("day_key", windowEnd)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as { updated_at: string } | null)?.updated_at ?? null;
  } catch {
    return null;
  }
}

async function readLots(windowStart: string, windowEnd: string): Promise<VinylLot[]> {
  const { db } = await import("@/lib/db-client.server");
  // Postgres direto (postgres.js) não tem o teto de 1000 linhas do PostgREST: 1 consulta só
  // (a paginação por OFFSET sem ORDER BY podia pular/duplicar lotes entre páginas).
  const { data, error } = await db
    .from("lots")
    .select(LOT_COLUMNS)
    .gte("day_key", windowStart)
    .lte("day_key", windowEnd);
  if (error) throw error;
  return sortLots(((data as LotRow[] | null) ?? []).map(rowToLot));
}

/**
 * Diagnóstico (`step=windowaudit`, v0.85.3): depois do fix do limite de taxa (v0.85.2) a
 * varredura geral passou a ler TODAS as páginas da categoria "Disco de Vinil" — e o usuário
 * viu entrar "bastante lixo" (relógio, brinquedo…), provavelmente de casas generalistas que
 * etiquetam qualquer coisa nessa categoria e antes ficavam escondidas pelo bug. Aqui, por casa
 * (e por leilão), contamos os lotes da janela com e sem sinal de vinil no título
 * (`isVinylTitle`) e devolvemos amostras dos dois grupos — pra decidir o filtro com dado real
 * em vez de ampliar lista de termos no escuro. Só leitura.
 */
export async function auditWindowLots(opts: { house?: string; sample?: number } = {}): Promise<{
  window: [string, string];
  total: number;
  houses: {
    house: string;
    lots: number;
    withSignal: number;
    auctions: { idLeilao: string; lots: number; withSignal: number }[];
    noSignalSample: string[];
    withSignalSample: string[];
  }[];
}> {
  const days = upcomingDayKeys(WINDOW_DAYS);
  const windowStart = days[0]!;
  const windowEnd = days[days.length - 1]!;
  const sampleSize = Math.min(Math.max(opts.sample ?? 8, 1), 60);
  const houseFilter = opts.house?.trim().toLowerCase();
  const lots = (await readLots(windowStart, windowEnd)).filter(
    (lot) => !houseFilter || lot.house.toLowerCase().includes(houseFilter),
  );
  const byHouse = new Map<string, VinylLot[]>();
  for (const lot of lots) {
    const list = byHouse.get(lot.house) ?? [];
    list.push(lot);
    byHouse.set(lot.house, list);
  }
  const houses = [...byHouse.entries()].map(([house, list]) => {
    const signal = list.filter((lot) => isVinylTitle(lot.title));
    const noSignal = list.filter((lot) => !isVinylTitle(lot.title));
    const byAuction = new Map<string, { lots: number; withSignal: number }>();
    for (const lot of list) {
      const a = byAuction.get(lot.idLeilao) ?? { lots: 0, withSignal: 0 };
      a.lots += 1;
      if (isVinylTitle(lot.title)) a.withSignal += 1;
      byAuction.set(lot.idLeilao, a);
    }
    return {
      house,
      lots: list.length,
      withSignal: signal.length,
      auctions: [...byAuction.entries()].map(([idLeilao, a]) => ({ idLeilao, ...a })),
      noSignalSample: noSignal.slice(0, sampleSize).map((lot) => lot.title.slice(0, 90)),
      withSignalSample: signal.slice(0, sampleSize).map((lot) => lot.title.slice(0, 90)),
    };
  });
  houses.sort((a, b) => b.lots - b.withSignal - (a.lots - a.withSignal));
  return { window: [windowStart, windowEnd], total: lots.length, houses };
}

/**
 * Limpeza retroativa: `lots` só recebe upsert (nunca apaga o que não veio na varredura
 * atual — merge durável), então itens capturados ANTES de um fix de filtro (ex.: joalheria/
 * colecionismo entrando pelo `galleryscan`, v0.69.42–44) ficam no banco pra sempre até
 * alguém limpar manualmente. Relê a janela atual, reaplica `looksNonVinyl` no título (mesmo
 * critério da varredura) e apaga os que não deveriam ter entrado — `lot_ai`/`lot_ident`/
 * `lot_market`/`lot_condition` somem junto por `ON DELETE CASCADE`; `lot_sales` (histórico)
 * NUNCA é tocado aqui. Devolve os títulos removidos (até `limit`) pra conferência manual.
 */
export async function pruneNonVinylLots(
  dryRun = false,
  limit = 200,
): Promise<{ scanned: number; removed: number; removedTitles: { id: string; title: string }[] }> {
  const days = upcomingDayKeys(WINDOW_DAYS);
  const windowStart = days[0]!;
  const windowEnd = days[days.length - 1]!;
  const lots = await readLots(windowStart, windowEnd);
  const bad = lots.filter((lot) => looksNonVinyl(lot.title));
  const sample = bad.slice(0, limit).map((lot) => ({ id: lot.id, title: lot.title }));
  if (dryRun || !bad.length) {
    return { scanned: lots.length, removed: bad.length, removedTitles: sample };
  }

  const { db } = await import("@/lib/db-client.server");
  const ids = bad.map((lot) => lot.id);
  const CHUNK = 200;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { error } = await db
      .from("lots")
      .delete()
      .in("id", ids.slice(i, i + CHUNK));
    if (error) throw error;
  }
  if (memCache) memCache.lots = memCache.lots.filter((lot) => !bad.some((b) => b.id === lot.id));

  return { scanned: lots.length, removed: bad.length, removedTitles: sample };
}

/** Une (por id) o cache em memória + o banco (best-effort) + os recém-varridos. */
async function mergeSources(
  windowStart: string,
  windowEnd: string,
  fresh: VinylLot[],
): Promise<VinylLot[]> {
  const merged = new Map<string, VinylLot>();
  if (memCache) {
    for (const lot of memCache.lots) {
      if (lot.dayKey >= windowStart && lot.dayKey <= windowEnd) merged.set(lot.id, lot);
    }
  }
  try {
    for (const lot of await readLots(windowStart, windowEnd)) merged.set(lot.id, lot);
  } catch (error) {
    console.error("[leiloesbr] não foi possível ler os lotes do banco", error);
  }
  for (const lot of fresh) merged.set(lot.id, lot); // recém-varridos vencem (preço novo)
  return sortLots([...merged.values()]);
}

async function fillArtists(fresh: VinylLot[]): Promise<void> {
  if (!fresh.length) return;
  try {
    const { fillMissingArtists } = await import("./known-artists.server");
    await fillMissingArtists(fresh);
  } catch (error) {
    console.error("[leiloesbr] não foi possível aplicar a base de artistas", error);
  }
}

/**
 * Preenche o nº do lote (que NÃO vem na listagem geral) buscando o catálogo de
 * cada leilão no site da casa (`catalogo.asp?Num=`). Processa até `maxAuctions`
 * leilões por chamada (para caber no tempo do servidor) e devolve quantos lotes
 * atualizou e quantos leilões ainda faltam. Persiste no banco e atualiza o cache.
 */
/** Lista os leilões (domínio + idLeilao) que ainda têm lotes SEM número — p/ diagnóstico. */
export async function listMissingAuctions(
  limit = 5,
): Promise<{ domain: string; idLeilao: string; ids: string[] }[]> {
  const days = upcomingDayKeys(WINDOW_DAYS);
  const windowStart = days[0]!;
  const windowEnd = days[days.length - 1]!;
  let lots: VinylLot[] = [];
  try {
    lots = await mergeSources(windowStart, windowEnd, []);
  } catch {
    return [];
  }
  const { parseAuctionRef } = await import("./leiloesbr-catalog.server");
  const auctions = new Map<string, { domain: string; idLeilao: string; ids: string[] }>();
  for (const lot of lots) {
    if (lot.lote) continue;
    const ref = parseAuctionRef(lot.url);
    if (!ref) continue;
    const key = `${ref.domain}|${ref.idLeilao}`;
    const entry = auctions.get(key) ?? { domain: ref.domain, idLeilao: ref.idLeilao, ids: [] };
    if (entry.ids.length < 5) entry.ids.push(lot.idPeca);
    auctions.set(key, entry);
  }
  return [...auctions.values()].slice(0, limit);
}

/** Tempo máximo (ms) que `enrichMissingLotes` gasta buscando catálogos por chamada. */
const ENRICH_BUDGET_MS = 60_000;
/** Tempo máximo (ms) por leilão dentro do `enrich` — um catálogo lento não trava o bloco. */
const ENRICH_AUCTION_MS = 25_000;

export async function enrichMissingLotes(
  maxAuctions = 6,
  offset = 0,
  extended = false,
): Promise<{
  updated: number;
  total: number;
  nextOffset: number | null;
  done: boolean;
  persisted: boolean;
}> {
  const windowStart = dayKeyAt(extended ? WINDOW_DAYS : 0);
  const windowEnd = dayKeyAt(extended ? FORWARD_DAYS - 1 : WINDOW_DAYS - 1);

  let lots: VinylLot[];
  try {
    lots = await mergeSources(windowStart, windowEnd, []);
  } catch {
    return { updated: 0, total: 0, nextOffset: null, done: true, persisted: false };
  }

  const { parseAuctionRef, fetchLoteMap } = await import("./leiloesbr-catalog.server");

  // Lista ESTÁVEL de TODOS os leilões da janela (ordenada), guardando quais idPecas
  // ainda estão SEM número. A lista não encolhe entre chamadas, então o cursor
  // `offset` avança de forma determinística por todos os leilões (não repete os 6
  // primeiros). Leilões de casas fora da plataforma simplesmente não rendem número.
  const auctions = new Map<string, { domain: string; idLeilao: string; missing: Set<string> }>();
  for (const lot of lots) {
    const ref = parseAuctionRef(lot.url);
    if (!ref) continue;
    const key = `${ref.domain}|${ref.idLeilao}`;
    const entry = auctions.get(key) ?? {
      domain: ref.domain,
      idLeilao: ref.idLeilao,
      missing: new Set<string>(),
    };
    if (!lot.lote) entry.missing.add(lot.idPeca);
    auctions.set(key, entry);
  }
  const all = [...auctions.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
  const total = all.length;
  const start = Math.max(0, offset);
  const batch = all.slice(start, start + maxAuctions);

  // Orçamento de tempo: o cron (curl --max-time 120) derrubava a run inteira quando um bloco
  // de leilões lentos passava disso. Ao estourar o orçamento, para de buscar catálogos e
  // devolve `nextOffset` no ponto onde parou — o cursor continua de lá na chamada seguinte.
  const deadline = Date.now() + ENRICH_BUDGET_MS;
  let processed = 0;
  const loteByPeca = new Map<string, string>();
  for (const auction of batch) {
    if (processed > 0 && Date.now() > deadline) break;
    processed++;
    if (auction.missing.size === 0) continue; // leilão já completo — pula
    try {
      const auctionStart = Date.now();
      const map = await fetchLoteMap(
        auction.domain,
        auction.idLeilao,
        Math.min(deadline, auctionStart + ENRICH_AUCTION_MS),
      );
      if (Date.now() - auctionStart > ENRICH_AUCTION_MS) {
        console.warn(
          `[leiloesbr] enrich: catálogo lento, lido parcialmente (${auction.domain} leilão ${auction.idLeilao}, ${map.size} lotes com nº)`,
        );
      }
      for (const id of auction.missing) {
        const lote = map.get(id);
        if (lote) loteByPeca.set(id, lote);
      }
    } catch (error) {
      console.error("[leiloesbr] falha ao ler catálogo da casa", error);
    }
  }
  const stoppedAt = start + processed;
  const done = stoppedAt >= total;
  const nextOffset = done ? null : stoppedAt;
  if (!loteByPeca.size) return { updated: 0, total, nextOffset, done, persisted: true };

  // Aplica no cache em memória e coleta os lotes alterados para persistir.
  if (memCache) {
    for (const lot of memCache.lots) {
      const lote = loteByPeca.get(lot.idPeca);
      if (lote && !lot.lote) lot.lote = lote;
    }
  }
  const changed: VinylLot[] = [];
  for (const lot of lots) {
    const lote = loteByPeca.get(lot.idPeca);
    if (lote && !lot.lote) {
      lot.lote = lote;
      changed.push(lot);
    }
  }
  let persisted = true;
  try {
    await persistLots(changed);
  } catch (error) {
    console.error("[leiloesbr] não foi possível persistir os nº de lote", error);
    persisted = false;
  }

  return { updated: changed.length, total, nextOffset, done, persisted };
}

/**
 * Retorna os lotes da janela. A fonte GARANTIDA é o cache/merge em memória; o
 * banco é camada durável quando disponível (não quebra se a tabela não existir).
 * Varre o site quando está "stale" ou em `force`, mescla tudo por id (sem apagar)
 * e faz upsert best-effort — o "atualizar" acrescenta diferenças.
 */
export async function scrapeVinylLots(
  force = false,
): Promise<{ days: string[]; lots: VinylLot[]; updatedAt: string | null }> {
  const days = upcomingDayKeys(WINDOW_DAYS);
  const windowStart = days[0]!;
  const windowEnd = days[days.length - 1]!;

  // Leitura normal: NUNCA varre o site. O banco é a fonte da listagem, o que faz o
  // app funcionar igual em produção (onde a varredura de ~150 páginas excede o
  // tempo de execução do servidor e a requisição era abortada, deixando a tela vazia).
  if (!force) {
    // Cache "quente": mesma instância, mesma janela, dentro do TTL — devolve sem tocar
    // o banco (pula a leitura paginada de `lots` inteira + a consulta de `updatedAt`).
    if (
      memCache &&
      Date.now() - memCache.at < SNAPSHOT_TTL_MS &&
      memCache.days.length === days.length &&
      memCache.days.every((d, i) => d === days[i])
    ) {
      return { days: memCache.days, lots: memCache.lots, updatedAt: memCache.updatedAt };
    }

    const lots = await mergeSources(windowStart, windowEnd, []);
    if (lots.length) {
      const at = memCache?.at ?? Date.now();
      const updatedAt =
        (await latestUpdatedAt(windowStart, windowEnd)) ?? new Date(at).toISOString();
      memCache = { at, days, lots, updatedAt };
      return { days, lots, updatedAt };
    }
  }

  let fresh: VinylLot[] = [];
  try {
    fresh = await scrapePages((lot) => lot.dayKey >= windowStart && lot.dayKey <= windowEnd);
  } catch (error) {
    console.error("[leiloesbr] varredura falhou; usando o que já temos", error);
  }
  await fillArtists(fresh);

  const at = Date.now();
  const lots = await mergeSources(windowStart, windowEnd, fresh);

  if (fresh.length) {
    try {
      await persistLots(fresh);
      await pruneOutOfWindow();
    } catch (error) {
      console.error("[leiloesbr] não foi possível persistir os lotes", error);
    }
  }
  const updatedAt = (await latestUpdatedAt(windowStart, windowEnd)) ?? new Date(at).toISOString();
  memCache = { at, days, lots, updatedAt };
  return { days, lots, updatedAt };
}

/** Re-varre apenas UM dia, mescla (não apaga os demais) e faz upsert best-effort. */
export async function refreshVinylDay(
  day: string,
): Promise<{ days: string[]; lots: VinylLot[]; updatedAt: string | null }> {
  const days = upcomingDayKeys(WINDOW_DAYS);
  const windowStart = days[0]!;
  const windowEnd = days[days.length - 1]!;
  if (!days.includes(day)) return await scrapeVinylLots(true);

  let fresh: VinylLot[] = [];
  try {
    fresh = await scrapePages((lot) => lot.dayKey === day);
  } catch (error) {
    console.error("[leiloesbr] varredura do dia falhou", error);
  }
  await fillArtists(fresh);

  const at = fresh.length ? Date.now() : (memCache?.at ?? Date.now());
  const lots = await mergeSources(windowStart, windowEnd, fresh);

  if (fresh.length) {
    try {
      await persistLots(fresh);
    } catch (error) {
      console.error("[leiloesbr] não foi possível persistir os lotes do dia", error);
    }
  }
  const updatedAt = (await latestUpdatedAt(windowStart, windowEnd)) ?? new Date(at).toISOString();
  memCache = { at, days, lots, updatedAt };
  return { days, lots, updatedAt };
}

/**
 * Varredura em BLOCOS sequenciais: cada chamada varre `size` páginas a partir de
 * `fromPage` (ou da última página quando null) e faz upsert. Evita a varredura
 * completa numa única requisição (que estoura o tempo em produção). Retorna a
 * próxima página a varrer (null quando terminou a janela) e o total de páginas.
 */
export async function scrapeVinylChunk(
  fromPage: number | null,
  size: number,
  extended = false,
): Promise<{
  total: number;
  nextPage: number | null;
  scraped: number;
  persisted: boolean;
  failedPages: string[];
  emptyPages: number[];
}> {
  // `extended`: dias `WINDOW_DAYS`..`FORWARD_DAYS - 1` (cron das 02:00); senão os `WINDOW_DAYS` de hoje.
  const windowStart = dayKeyAt(extended ? WINDOW_DAYS : 0);
  const windowEnd = dayKeyAt(extended ? FORWARD_DAYS - 1 : WINDOW_DAYS - 1);

  let start = fromPage ?? 0;
  let total = fromPage ?? 0;
  if (fromPage == null) {
    const firstHtml = await fetchPage(1);
    total = lastPage(firstHtml);
    start = total;
  }

  // ⚠️ NÃO paramos mais cedo ao achar uma página cujo dia mínimo já passou da janela
  // (ver `scrapePages` acima, mesmo achado/fix) — a listagem intercala leilões, não é
  // estritamente ordenada por data, então uma página "fora da janela" não garante que
  // as páginas seguintes (números menores) também estejam. Sempre varremos até `end`
  // (ou `page=1`); o filtro por `dayKey` dentro do loop decide o que entra.
  //
  // (v0.85.2) Hipótese provável: a "intercalação" que motivou isso era o limite de taxa
  // (páginas vindo vazias em silêncio, ver `listingFetch`) — medido em produção, a
  // listagem vem ordenada do dia mais distante (página 1) pro mais próximo (última). Mesmo
  // assim mantemos a varredura completa por segurança; o custo é só tempo.
  const end = Math.max(start - size + 1, 1);
  const byId = new Map<string, VinylLot>();
  // Páginas que falharam/vieram sem card nenhum — antes eram puladas em silêncio, o que
  // escondeu por tempo indeterminado que a maior parte da listagem não rendia lote
  // (achado v0.85.1, ver `debugListingPages`). Expostas na resposta pro log do cron.
  const failedPages: string[] = [];
  const emptyPages: number[] = [];
  // Com o intervalo obrigatório entre requisições (`listingFetch`), cada página custa
  // ~3-4s; um bloco de 15 cabe folgado nos 120s do `curl` do cron, mas retries por página
  // vazia podem esticar. Orçamento de tempo: ao estourar, devolvemos `nextPage` apontando
  // pra primeira página NÃO processada e o chamador continua dali na próxima chamada.
  const started = Date.now();
  let lastDone = start + 1;
  for (let page = start; page >= end; page -= 1) {
    if (page < start && Date.now() - started > CHUNK_BUDGET_MS) break;
    lastDone = page;
    let html: string;
    try {
      html = await fetchPage(page);
    } catch (error) {
      failedPages.push(`${page}: ${(error as Error)?.message ?? "falha"}`);
      continue;
    }
    const lots = parseCards(html);
    if (!lots.length) {
      emptyPages.push(page);
      continue;
    }
    for (const lot of lots) {
      if (lot.dayKey < windowStart || lot.dayKey > windowEnd) continue;
      if (looksNonVinyl(lot.title)) continue;
      byId.set(lot.id, lot);
    }
  }

  const fresh = [...byId.values()];
  await fillArtists(fresh);
  let persisted = true;
  if (fresh.length) {
    try {
      await persistLots(fresh);
    } catch (error) {
      console.error("[leiloesbr] não foi possível persistir o bloco", error);
      persisted = false;
    }
  }

  const nextPage = lastDone <= 1 ? null : lastDone - 1;
  if (nextPage == null && !extended) {
    try {
      await pruneOutOfWindow();
    } catch (error) {
      console.error("[leiloesbr] não foi possível limpar lotes fora da janela", error);
    }
  }
  return {
    total: fromPage == null ? total : start,
    nextPage,
    scraped: fresh.length,
    persisted,
    failedPages,
    emptyPages,
  };
}
