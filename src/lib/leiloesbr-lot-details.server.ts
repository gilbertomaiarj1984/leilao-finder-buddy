import { publicFetch } from "./leiloesbr-auth.server";
import { auctionHouseDomain } from "./vinyl-parse";

/**
 * Detalhes de UM lote que só existem na página individual (`peca.asp?ID=<idPeca>`, mesma
 * lógica em toda casa — só o domínio muda), nunca na listagem geral nem nas páginas de conta:
 * - **Valor atual** (`VALOR_VALUE`, MESMO JSON `loadData`) — ao vivo, direto da página do
 *   próprio lote. Preferido sobre `price`/`priceById` (varredura geral, cron 3×/dia — fica
 *   defasado, e some de vez quando o leilão entra ao vivo e o lote sai da listagem pública).
 * - **Próximo lance** (`NOVO_VALOR`, JSON `loadData` embutido) — só o lote ABERTO traz isso.
 * - **Resultado da venda**, quando o leilão já terminou — a MESMA página/JSON também traz
 *   `MOSTRABTN_CLASS` ('is-vendido'|'is-naovendido') e `VALOR_VENDA`, os MESMOS campos que
 *   `leiloesbr-catalog.server.ts` já lê com sucesso para o Vinil Analytics (lá vêm do catálogo
 *   do leilão inteiro; aqui, da página do PRÓPRIO lote) — lidos com a mesma técnica de regex
 *   pontual no campo já usada para `NOVO_VALOR`, não um chute de texto livre. É o sinal MAIS
 *   RÁPIDO de "vendido" para quem só VIGIA (sem lance) — a página de vigia não traz status, e
 *   `lot_sales` só é preenchida pelo cron `step=sales` bem depois (e só depois que o LEILÃO
 *   INTEIRO termina — um lote pode já estar vendido num pregão ainda "ao vivo").
 * - **Casas do template ANTIGO** (catálogo HTML server-side, sem o JSON `loadData`): confirmado
 *   contra o HTML real (Robson Gini/Trem das 7) que a peça.asp NÃO embute `MOSTRABTN_CLASS`
 *   nessas casas. O sinal aqui é a CLASSE do botão de lance, que muda quando o leiloeiro bate o
 *   martelo: `<li id="fazerlance" class="is-CoolBtn lotevendido"><span>Lote Vendido</span></li>`
 *   — ver `parseSoldOldTemplate` abaixo (⚠️ NÃO usar marcadores de texto livre tipo "vendido"/
 *   "lote vendido": essa MESMA frase aparece nos Termos e Condições, presentes em TODA peça.asp,
 *   vendida ou não — daria falso positivo sempre).
 *
 * 1 requisição por lote serve os dois — usar só para conjuntos pequenos (vigiados + lances),
 * nunca para a listagem inteira.
 */

type LotDetails = { currentValue?: string; nextBid?: string; sold?: string; bids?: number };

/** Monta a URL do `peca.asp` no domínio da casa a partir da URL do lote + idPeca. */
function pecaUrl(lotUrl: string, idPeca: string): string | null {
  if (!idPeca) return null;
  const domain = auctionHouseDomain(lotUrl);
  return domain ? `${domain}/peca.asp?id=${idPeca}` : null;
}

/**
 * Converte um valor cru do `loadData` em número. Aceita "105", "105.00", "105,00",
 * "1.050,00" e "1,050.00" (com os dois separadores, o que vier POR ÚLTIMO é o decimal; ponto
 * sozinho em grupos de exatamente 3 dígitos — "1.050" — é milhar). Antes só `\d+([.,]\d+)?` casava,
 * e um lote acima de R$ 999 com milhar formatado ficava sem "Atual"/"Próximo".
 */
function parseLoadDataNumber(raw: string | undefined): number | null {
  const v = (raw ?? "").trim();
  if (!/^\d[\d.,]*$/.test(v)) return null;
  const lastDot = v.lastIndexOf(".");
  const lastComma = v.lastIndexOf(",");
  let normalized: string;
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? "." : ",";
    const thousands = dec === "." ? "," : ".";
    normalized = v.split(thousands).join("").replace(dec, ".");
  } else if (lastComma >= 0) {
    normalized = v.replace(",", "."); // vírgula sozinha = decimal (padrão BR)
  } else if (/^\d{1,3}(\.\d{3})+$/.test(v)) {
    normalized = v.split(".").join("");
  } else {
    normalized = v;
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

/** Formata um valor cru (string numérica) do `loadData` em BRL, ou `null` se inválido. */
function formatValor(raw: string | undefined): string | null {
  const n = parseLoadDataNumber(raw);
  if (n == null || n <= 0) return null;
  return n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatNumber(n: number | null): string | null {
  return n != null && n > 0
    ? n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })
    : null;
}

/** Valor de um campo numérico do `loadData` — com ou sem aspas (`"X":"105,00"` / `"X":105`). */
function loadDataField(html: string, field: string): string | undefined {
  const m = html.match(new RegExp(`"${field}"\\s*:\\s*"?\\s*(\\d[\\d.,]*)`));
  return m?.[1]?.replace(/[.,]$/, "");
}

/** Campo `<input type="hidden" name="X" value="V">` do formulário de lance do template ANTIGO. */
function hiddenInput(html: string, name: string): string | undefined {
  const m = new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, "i").exec(html)?.[0];
  return m ? /value=["']([^"']*)["']/i.exec(m)?.[1] : undefined;
}

export type LivePeca = {
  /** "new" = JSON `loadData` (fazerlance.asp); "old" = formulário POST em `peca.asp`; null = nenhum. */
  template: "new" | "old" | null;
  currentValue: number | null;
  nextBid: number | null;
  qtdLances: string;
  winning: boolean;
  /** Template antigo: campos ocultos do formulário, repetidos no envio. */
  oldForm: { valorMinimo: string; lanceclicado: string; vold: string } | null;
};

/**
 * Valores AO VIVO da página da peça para o lance agendado. Template novo: `VALOR_VALUE`,
 * `NOVO_VALOR`, `QTDLANCE` (o `qtdl` do formulário) e `VENCENDO` (true só com a página lida COM
 * login). Template antigo (sem `loadData`): valor atual em `<span class="is-valor">`, próximo
 * lance em `ValorMinimo` e `vold` (valor atual) nos campos ocultos do formulário `frmLances`.
 */
export function parseLivePeca(html: string): LivePeca {
  const newNext = parseLoadDataNumber(loadDataField(html, "NOVO_VALOR"));
  if (newNext !== null) {
    return {
      template: "new",
      currentValue: parseLoadDataNumber(loadDataField(html, "VALOR_VALUE")),
      nextBid: newNext,
      qtdLances: loadDataField(html, "QTDLANCE") ?? "0",
      winning: /"VENCENDO"\s*:\s*true/.test(html),
      oldForm: null,
    };
  }
  const minimo = hiddenInput(html, "ValorMinimo");
  if (minimo !== undefined && /name=["']IdPeca["']/i.test(html)) {
    const atual = /Valor\s+Atual[\s\S]{0,300}?is-valor["'][^>]*>\s*([\d.,]+)/i.exec(html)?.[1];
    return {
      template: "old",
      currentValue: parseLoadDataNumber(atual) ?? parseLoadDataNumber(hiddenInput(html, "vold")),
      nextBid: parseLoadDataNumber(minimo),
      qtdLances: "0",
      winning: false,
      oldForm: {
        valorMinimo: minimo,
        lanceclicado: hiddenInput(html, "lanceclicado") ?? "0",
        vold: hiddenInput(html, "vold") ?? "",
      },
    };
  }
  return {
    template: null,
    currentValue: null,
    nextBid: null,
    qtdLances: "0",
    winning: false,
    oldForm: null,
  };
}

/** Extrai o valor atual (VALOR_VALUE) do HTML da peça e formata em BRL. */
function parseCurrentValue(html: string): string | null {
  return formatValor(loadDataField(html, "VALOR_VALUE"));
}

/** Extrai o próximo lance (NOVO_VALOR) do HTML da peça e formata em BRL. */
function parseNextBid(html: string): string | null {
  return formatValor(loadDataField(html, "NOVO_VALOR"));
}

// Classe do botão de lance quando o leiloeiro já bateu o martelo (template ANTIGO). Token CSS
// só usado nesse estado — não colide com o texto livre "Lote vendido" dos Termos e Condições
// (que também está presente, sem espaço, em toda peça.asp, vendida ou não).
const OLD_TEMPLATE_SOLD_CLASS_RE = /\blotevendido\b/;
// "Valor de venda" e o preço vêm no MESMO bloco, mas em spans SEPARADOS
// (`<span class="is-rs">R$</span> <span class="is-valor">15,00</span>`) — não como texto
// contínuo "R$ 15,00" (por isso não dá pra reaproveitar o `BRL_RE` do catálogo aqui).
const OLD_TEMPLATE_PRICE_RE =
  /valor\s+de\s+venda[\s\S]{0,300}?is-valor"[^>]*>\s*([\d.]{1,12},\d{2})/i;

/** Fallback de texto/classe para casas do template ANTIGO (peça.asp sem JSON `loadData`). */
function parseSoldOldTemplate(html: string): string | undefined {
  if (!OLD_TEMPLATE_SOLD_CLASS_RE.test(html)) return undefined;
  const price = html.match(OLD_TEMPLATE_PRICE_RE)?.[1];
  return price ? `R$ ${price}` : "Vendido";
}

/**
 * Mesmos campos do `loadData` que `leiloesbr-catalog.server.ts` já lê com sucesso do catálogo
 * (`MOSTRABTN_CLASS`, `VALOR_VENDA`) — aqui embutidos na página do PRÓPRIO lote. `is-naovendido`
 * é um sinal EXPLÍCITO de "não vendido" (fail-closed: undefined, sem cair no fallback abaixo).
 * Quando o campo nem existe (casa do template ANTIGO, sem esse JSON), cai em
 * `parseSoldOldTemplate` (classe do botão de lance, ver acima).
 */
function parseSold(html: string): string | undefined {
  const status = html.match(/"MOSTRABTN_CLASS":"([^"]*)"/)?.[1];
  if (status === "is-vendido") {
    const valor = html.match(/"VALOR_VENDA":"([^"]*)"/)?.[1]?.trim();
    return valor && valor !== "0" ? `R$ ${valor},00` : "Vendido";
  }
  if (status === "is-naovendido") return undefined;
  return parseSoldOldTemplate(html);
}

/**
 * Nº de lances do lote, para casas cujo catálogo não traz `QTDLANCE` (RT Leilões e Artes): a
 * página do lote mostra "Histórico de lances: <a>10 lance(s)</a>". Sem o rótulo (nenhum lance
 * ainda) devolve `undefined`. Também aceita o campo `QTDLANCE` do JSON `loadData`, quando existe.
 */
export function parseBidCount(html: string): number | undefined {
  const m =
    html.match(/Hist[óo]rico\s+de\s+lances[\s\S]{0,400}?(\d+)\s*lance\(s\)/i)?.[1] ??
    html.match(/"QTDLANCE"\s*:\s*"?(\d+)/)?.[1];
  return m === undefined ? undefined : Number(m);
}

async function fetchOne(target: {
  id: string;
  idPeca: string;
  url: string;
}): Promise<[string, LotDetails] | null> {
  const url = pecaUrl(target.url, target.idPeca);
  if (!url) return null;
  try {
    // Referer da própria casa (não o padrão leiloesbr.com.br de `publicFetch`) — ver o
    // mesmo fix em `leiloesbr-catalog.server.ts` (v0.85.0): Referer de origem cruzada
    // pro domínio da casa zera a resposta em silêncio (HTTP 200 vazio, nunca um erro).
    const domain = auctionHouseDomain(target.url);
    const html = await publicFetch(url, domain ? { referer: `${domain}/` } : {});
    const details: LotDetails = {};
    const currentValue = parseCurrentValue(html);
    if (currentValue) details.currentValue = currentValue;
    const nextBid = parseNextBid(html);
    if (nextBid) details.nextBid = nextBid;
    // Casas do template ANTIGO (ex.: Trem das 7) não embutem o `loadData`: o valor atual e o
    // próximo lance saem do formulário `frmLances` (mesmo leitor do lance agendado).
    if (!details.currentValue || !details.nextBid) {
      const live = parseLivePeca(html);
      if (live.template === "old") {
        const cur = formatNumber(live.currentValue);
        const next = formatNumber(live.nextBid);
        if (!details.currentValue && cur) details.currentValue = cur;
        if (!details.nextBid && next) details.nextBid = next;
      }
    }
    const sold = parseSold(html);
    if (sold) details.sold = sold;
    const bids = parseBidCount(html);
    if (bids !== undefined) details.bids = bids;
    return details.currentValue || details.nextBid || details.sold || bids !== undefined
      ? [target.id, details]
      : null;
  } catch {
    return null;
  }
}

/**
 * Busca os detalhes de cada lote, com concorrência limitada e um teto de alvos (protege o
 * tempo do servidor). Chave/dedup por `id` (`${idLeilao}-${idPeca}`), NUNCA por `idPeca`
 * sozinho — `idPeca` é só único DENTRO de uma casa/leilão; casas diferentes (instalações
 * independentes da mesma plataforma) reaproveitam os mesmos números, então dedupar ou
 * indexar só por `idPeca` já misturou o resultado de venda de um lote vigiado com outro lote
 * (de outra casa) que só coincidia no `idPeca`. Best-effort: lotes que falharem ou não
 * trouxerem nada de útil simplesmente ficam de fora do mapa.
 */
const MAX_PARALLEL_FETCHES = 8;
let activeFetches = 0;
const waiting: (() => void)[] = [];
async function acquireSlot(): Promise<void> {
  if (activeFetches < MAX_PARALLEL_FETCHES) {
    activeFetches++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}
function releaseSlot(): void {
  const next = waiting.shift();
  if (next)
    next(); // passa a vaga adiante sem baixar o contador
  else activeFetches--;
}

export async function fetchLotDetails(
  targets: { id: string; idPeca: string; url: string }[],
): Promise<Record<string, LotDetails>> {
  const byId = new Map<string, { idPeca: string; url: string }>(); // id -> {idPeca, url} (dedup por lote)
  for (const t of targets) {
    if (t?.id && t?.idPeca && t?.url && !byId.has(t.id))
      byId.set(t.id, { idPeca: t.idPeca, url: t.url });
  }
  const list = [...byId].slice(0, 100).map(([id, v]) => ({ id, idPeca: v.idPeca, url: v.url }));
  const out: Record<string, LotDetails> = {};
  // Limite GLOBAL (todas as chamadas juntas): a home manda vários blocos ao mesmo tempo e, antes,
  // cada um abria 8 páginas de casas em paralelo (até ~32 ao mesmo tempo), saturando o servidor.
  await Promise.all(
    list.map(async (item) => {
      await acquireSlot();
      try {
        const res = await fetchOne(item);
        if (res) out[res[0]] = res[1];
      } finally {
        releaseSlot();
      }
    }),
  );
  return out;
}
