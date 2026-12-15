import {
  ArrowRightLeft,
  Binoculars,
  Disc3,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Star,
  Trash2,
} from "lucide-react";
import { demandAgeLabel, isDemandStale } from "@/lib/lot-demand";
import { LotBidScheduleButton } from "@/components/vinyl/lot-bid-schedule-button";
import { HouseNameWithStore } from "@/components/vinyl/auction-store";
import { HouseLight } from "@/components/vinyl/house-light";
import { HouseUf } from "@/components/vinyl/house-uf";
import { useEffect, useRef, useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import {
  EvaluateCornerButton,
  LotTags,
  ReevaluateIconButton,
  ScoreCorner,
} from "@/components/vinyl/ai-score";
import { TracklistHover } from "@/components/vinyl/tracklist-hover";
import { formatAiAlbum, type LotAi, type LotMarket } from "@/components/vinyl/ai-score-utils";
import { ConditionBadges } from "@/components/vinyl/condition-badges";
import type { Condition } from "@/lib/grading";
import { trashBadgeLabel, trashBadgeTitle, type ExclusionSignal } from "@/lib/lot-exclusion";
import { LotEditionButton } from "@/components/vinyl/lot-edition-button";
import { LOOKOUT_CONFIDENT_MIN, priceVsCeiling, type LookoutHit } from "@/lib/lookout-match";
import {
  auctionStarted,
  bidIsSold,
  bidIsWinning,
  decodeHtmlEntities,
  effectiveBidStatus,
  splitRecordSpec,
  lotOpenUrl,
  parsePrice,
} from "@/lib/vinyl-parse";
import { OWNED_CONFIDENT_MIN, type OwnedHit } from "@/lib/wantlist-match";
import { useIsMobile } from "@/lib/use-is-mobile";

import { LiveStatusMark, type LiveStatus } from "./live-status-mark";
import { LotCardMobile } from "./mobile/lot-card-mobile";

type CardLot = {
  // Opcional só por cautela de tipagem; todo lote real tem id (chave da tabela `lots`) — sem
  // ele, o botão de IA do card e as vendas passadas do painel de detalhes não aparecem.
  id?: string;
  title: string;
  url: string;
  image: string | null;
  price: string;
  time: string;
  house: string;
  uf: string;
  dayKey: string;
  watched: boolean;
  lote?: string;
  myBid?: string;
  nextBid?: string; // próximo lance mínimo (quando conhecido — via peca.asp)
  /** Leitura ao vivo do lote: "loading" = valor ainda é o da varredura; "error" = não atualizou. */
  liveStatus?: LiveStatus;
};

function LotCardDesktop({
  lot,
  busy,
  onToggle,
  showDate = false,
  bidStatus: rawBidStatus,
  sold,
  ai,
  market,
  album,
  condition,
  demand,
  owned,
  onOpenOwned,
  onEditTags,
  possibleTrash,
  onExclude,
  onDismissTrash,
  lookout,
  onToggleLookout,
  followed,
  onToggleFollow,
  onResolveLookout,
  origin,
  dateBar,
}: {
  lot: CardLot;
  busy: boolean;
  onToggle: () => void;
  showDate?: boolean;
  bidStatus?: string | null;
  // Lote VENDIDO (`lot_sales`, casado por id) — só chega preenchido para vigiados/lances
  // (o chamador escopa a consulta a esse conjunto). String = "Vendido" ou o valor de venda
  // quando capturado; `undefined`/`null`/"" = não vendido (ou sem dado ainda).
  sold?: string | null;
  ai?: LotAi;
  market?: LotMarket;
  // Estado de conservação (Disco/Capa/encarte + Score/Faixa), resolvido pelo pai. Quando
  // indefinido (sem sinal no texto), os badges simplesmente não aparecem.
  condition?: Condition | null;
  // Sinais de demanda do catálogo (visualizações/lances), resolvidos pelo pai. Ajudam a
  // identificar lotes "quentes" antes do leilão. Ausentes → badge não aparece.
  demand?: { views: number | null; bids: number | null; at?: string | null } | null;
  // Artista/álbum identificado pela IA (avaliação completa OU identificação simples),
  // já resolvido pelo pai. Priorizado sobre o título quando existir.
  album?: string | null;
  // Relação com a Coleção (disco que o usuário JÁ possui), resolvida pelo pai. O ícone
  // aparece em TODO card: `null` = cinza (sem relação); `score` ≥ 80% = roxo confiante;
  // 60–80% = roxo com "?" (incerto/sugerido). Clicar abre o painel (`onOpenOwned`).
  owned?: OwnedHit | null;
  onOpenOwned?: () => void;
  onEditTags?: (next: string[]) => void;
  // Casamento por palavras-chave contra lotes já excluídos (ver src/lib/lot-exclusion.ts) —
  // só sinaliza, NUNCA esconde o lote sozinho. Ausente/null = sem sinal (badge não aparece).
  possibleTrash?: ExclusionSignal | null;
  // Presente só nas listagens onde faz sentido excluir (ver index.tsx) — botão de exclusão
  // definitiva não aparece quando ausente.
  onExclude?: () => void;
  // Clicar no badge "possível lixo" → "isto NÃO é lixo": nega os termos que causaram o
  // casamento (aprendizado global, ver dismissPossibleTrash). Sem isso o badge é só leitura.
  onDismissTrash?: () => void;
  // "Ficar de olho": `on` = ESTE lote foi marcado como compra muito em vista; `hit` = este lote
  // casa (artista+álbum) com um disco que o usuário está de olho (outro lote, ex.: reapareceu em
  // leilão futuro) — destaca o card (borda própria) e mostra o selo. `maxPrice` é o teto do item.
  // O botão de marcar só aparece com `onToggleLookout`; confirmar/descartar só com
  // `onResolveLookout` (decisão por lote, aprendida em `app_state.lookout_links`).
  lookout?: { on: boolean; hit: LookoutHit | null; maxPrice: number | null };
  onToggleLookout?: () => void;
  // Vigiados: acompanhar este lote (sobe para o painel "Acompanhando" com o pregão da casa). O
  // botão ★ só aparece com `onToggleFollow`.
  followed?: boolean;
  onToggleFollow?: () => void;
  onResolveLookout?: (decision: "confirm" | "dismiss") => void;
  // Barra superior de origem (visão "Por artista" dos Vigiados): casa, pregão e data. A cor
  // segue o estado do card — amarelo vigiando, verde ganhando, vermelho coberto.
  // Faixa grossa no topo com a data do lote (catálogos multi-dia na visão "Por casa").
  dateBar?: string;
  origin?: {
    house: string;
    // Casa com algum lote meu vencendo (★ verde) e/ou coberto (★ vermelha).
    houseWinning?: boolean;
    houseCovered?: boolean;
    idLeilao: string;
    days: string;
    multiDay: boolean;
    // Mover este lote para outro artista (botão na barra).
    onMove?: () => void;
  };
}) {
  // Imagens hotlinkadas das casas às vezes falham (403/404/expirada) — troca para o mesmo
  // placeholder "sem imagem". (O transbordo do texto do `alt` por cima do card é evitado de
  // vez com `alt=""` + a caixa de mídia com altura fixa e overflow-hidden abaixo.)
  const [imgFailed, setImgFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // A imagem é renderizada no HTML do servidor e o navegador começa a carregá-la ANTES da
    // hidratação anexar o `onError` — uma falha rápida (ex.: 404) passa despercebida pelo
    // listener. Checa no mount se ela já falhou (naturalWidth 0 num <img> "completo").
    if (imgRef.current?.complete && imgRef.current.naturalWidth === 0) setImgFailed(true);
  }, [lot.image]);
  // Decodifica entidades HTML no MOMENTO DE RENDERIZAR: lotes já gravados no banco ANTES do
  // fix de decode na varredura ainda trazem `&#34;`/`&amp;` literais no título — decodificar
  // aqui conserta a exibição sem depender de re-scrape. Idempotente em texto já limpo.
  const { name: title, spec: titleSpec } = splitRecordSpec(decodeHtmlEntities(lot.title));
  // Linha padrão de identificação da IA (Artista — Álbum (Ano)), quando houver.
  const aiLabel = album ? formatAiAlbum(decodeHtmlEntities(album), market?.year) : "";
  // Cores (mesma regra do painel): meu lance ganhando = verde; meu lance coberto = vermelho;
  // apenas vigiado = amarelo; caso contrário, borda neutra.
  // "Vencendo" defasado + vendido por mais que o meu lance → coberto (ver effectiveBidStatus).
  const bidStatus = effectiveBidStatus(rawBidStatus, lot.myBid, sold);
  const hasBid = bidStatus !== undefined && bidStatus !== null && bidStatus !== "";
  const winning = hasBid && bidIsWinning(bidStatus as string);
  // Vendido: `lot_sales` (mais informativo, com preço) OU o status do lance já mostra
  // encerrado-com-venda ("Coberto e Vendido"/"Vendido"/"Vencedor"/"Arrematado") — este
  // último é MAIS RÁPIDO (a página "Meus lances" atualiza na hora; `lot_sales` só depois
  // do cron varrer o catálogo). Fail-closed: "Não vendido" nunca marca.
  // Guarda adicional: um leilão que AINDA NÃO COMEÇOU não pode ter lote vendido — protege
  // contra `sold`/`bidStatus` errados por colisão de id (`idLeilao`/`idPeca` reaproveitados
  // por outro leilão da mesma casa ao longo do tempo) que atribuiriam a um vigiado futuro o
  // resultado de venda de um leilão antigo já encerrado. Só aplica quando temos data+hora
  // (`dayKey` no formato yyyy-mm-dd + `time`) para decidir; sem isso (ex.: lances, sem
  // `time`), não bloqueia — mantém o comportamento anterior.
  const notStartedYet = Boolean(lot.dayKey && lot.time) && !auctionStarted(lot.dayKey, lot.time);
  const soldLabel = notStartedYet
    ? undefined
    : sold || (hasBid && bidIsSold(bidStatus as string) ? "Vendido" : undefined);
  // Quando estou VENCENDO, o valor atual É o meu lance (a listagem pública traz o
  // valor defasado, anterior ao meu lance vencedor). Quando estou coberto, o valor
  // atual é o da listagem (o lance que me cobriu).
  const currentPrice = winning && lot.myBid ? lot.myBid : lot.price;
  // Precedência da borda: lance (verde/vermelho) > vigiando (amarelo) > de olho (fúcsia).
  const lookoutActive = Boolean(lookout && (lookout.on || lookout.hit));
  const cardClass = hasBid
    ? winning
      ? "border-green-500 ring-1 ring-green-500/40"
      : "border-red-500 ring-1 ring-red-500/40"
    : lot.watched
      ? "border-yellow-500 ring-1 ring-yellow-500/40"
      : lookoutActive
        ? "border-fuchsia-500 ring-1 ring-fuchsia-500/40"
        : "border-border";
  return (
    <article
      className={`relative flex flex-col overflow-hidden rounded-md border bg-card ${cardClass}`}
    >
      {/* Tarja diagonal "Vendido" — lote vigiado/com lance cujo leilão já terminou com venda
          confirmada (`lot_sales` OU o status do lance). Fica por cima de tudo (imagem,
          badges) mas não bloqueia cliques nos botões abaixo dela. */}
      {soldLabel ? (
        <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
          <div className="absolute left-1/2 top-[38%] w-[150%] -translate-x-1/2 -translate-y-1/2 -rotate-[32deg] bg-red-600 py-1 text-center text-xs font-bold uppercase tracking-widest text-white shadow-md">
            Vendido{soldLabel !== "Vendido" ? ` — ${soldLabel}` : ""}
          </div>
        </div>
      ) : null}
      {dateBar && !origin ? (
        <div
          className={`px-3 py-1.5 text-center text-sm font-bold tracking-wide ${
            hasBid
              ? winning
                ? "bg-green-500 text-white"
                : "bg-red-500 text-white"
              : lot.watched
                ? "bg-yellow-400 text-yellow-950"
                : "bg-secondary text-foreground"
          }`}
        >
          {dateBar}
        </div>
      ) : null}
      {origin ? (
        <div
          className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1.5 text-xs font-medium ${
            hasBid
              ? winning
                ? "bg-green-500 text-white"
                : "bg-red-500 text-white"
              : "bg-yellow-400 text-yellow-950"
          }`}
        >
          <HouseLight
            house={origin.house}
            idLeilao={origin.idLeilao}
            className="bg-white/90 !p-0.5"
          />
          <HouseNameWithStore house={origin.house} idLeilao={origin.idLeilao} />
          <HouseUf house={origin.house} className="text-inherit opacity-80" />
          {origin.houseWinning || origin.houseCovered ? (
            <span className="inline-flex items-center gap-0.5 rounded bg-white/90 px-1 text-[11px] leading-4">
              {origin.houseWinning ? (
                <span className="text-green-600" title="Casa com lance vencendo">
                  ★
                </span>
              ) : null}
              {origin.houseCovered ? (
                <span className="text-red-600" title="Casa com lance coberto">
                  ★
                </span>
              ) : null}
            </span>
          ) : null}
          <span>Pregão {origin.idLeilao}</span>
          {origin.days ? <span>{origin.days}</span> : null}
          {origin.multiDay ? (
            <span className="rounded bg-black/15 px-1.5 py-px text-[10px] font-bold uppercase tracking-wide">
              multi-dia
            </span>
          ) : null}
          {origin.onMove ? (
            <button
              type="button"
              onClick={origin.onMove}
              title="Mover este lote para outro artista"
              aria-label="Mover este lote para outro artista"
              className="ml-auto rounded bg-black/15 p-1 hover:bg-black/25"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="relative flex flex-1 flex-col">
        {ai && ai.score !== null ? (
          <ScoreCorner ai={ai} market={market} price={lot.price} />
        ) : lot.id ? (
          <EvaluateCornerButton
            lot={{
              id: lot.id,
              title: lot.title,
              price: lot.price,
              house: lot.house,
              image: lot.image,
            }}
          />
        ) : null}
        {/* Relação com a Coleção: ícone no canto DIREITO, logo ABAIXO da nota da IA. Aparece em
          TODO card — CINZA quando não há relação; ROXO quando confirmada; ROXO + "?" quando
          incerta/sugerida. Clicar abre o painel para ver o disco, desfazer ou criar a relação. */}
        {(() => {
          const confident = owned != null && owned.score >= OWNED_CONFIDENT_MIN;
          const tip = !owned
            ? "Relação com a Coleção — toque para ver/definir"
            : confident
              ? `Já tenho na Coleção${owned.label ? `: ${owned.label}` : ""}`
              : `Provável: já tenho na Coleção${owned.label ? `: ${owned.label}` : ""} — toque para confirmar`;
          const tone = !owned ? "bg-zinc-500/80" : "bg-purple-600";
          return (
            <div className="absolute right-2 top-9 z-10">
              <button
                type="button"
                onClick={onOpenOwned}
                className={`flex items-center gap-0.5 rounded-full px-1.5 py-1 text-white shadow ${tone}`}
                title={tip}
                aria-label={tip}
              >
                <Disc3 className="h-3.5 w-3.5" />
                {owned && !confident ? (
                  <span className="text-[10px] font-bold leading-none">?</span>
                ) : null}
              </button>
            </div>
          );
        })()}
        {/* Tracklist do álbum (IA): ícone logo ABAIXO do da Coleção; o hover mostra as faixas com
          bolinha verde/amarela/vermelha pela fama (vermelho = desconhecida e/ou lado B). */}
        <div className="absolute right-2 top-[3.75rem] z-10">
          <TracklistHover
            hasTracklist={ai?.hasTracklist}
            title={aiLabel || undefined}
            lotId={lot.id}
          />
        </div>
        {/* Nº do lote no canto superior ESQUERDO, espelhando a nota da IA (canto direito).
          Visão padrão de todos os cards. */}
        {lot.lote ? (
          <div className="absolute left-2 top-2 z-10">
            <span
              className="max-w-[7rem] truncate whitespace-nowrap rounded-full bg-secondary px-2 py-0.5 text-xs font-bold text-foreground shadow"
              title={`Nº do lote: ${lot.lote}`}
            >
              Lote {lot.lote}
            </span>
          </div>
        ) : null}
        {/* Caixa de mídia de ALTURA FIXA com overflow-hidden: enquanto a imagem carrega (ou se
          falha), o navegador desenha o texto do `alt` (o título, às vezes enorme) no lugar —
          e sem o clip ele transbordava por cima do card inteiro. Aqui ele fica contido. */}
        <a
          href={lotOpenUrl(lot.url, lot.title, lot.lote)}
          target="_blank"
          rel="noreferrer"
          className="relative block h-44 w-full overflow-hidden bg-secondary"
        >
          {lot.image && !imgFailed ? (
            <img
              ref={imgRef}
              src={lot.image}
              alt=""
              loading="lazy"
              className="absolute inset-0 h-full w-full object-contain p-2"
              onError={() => setImgFailed(true)}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              sem imagem
            </div>
          )}
        </a>
        <div className="flex flex-1 flex-col gap-3 p-4">
          {/* Artista/álbum da IA (mais acertivo) em destaque; o título original vira
            linha secundária. Sem identificação, mostra só o título como antes. */}
          {aiLabel ? (
            <div>
              <p className="line-clamp-2 text-sm font-medium leading-snug text-foreground">
                {aiLabel}
              </p>
              {/* Título original: alguns leiloeiros colocam a descrição INTEIRA do lote aqui (o
                site guarda o texto completo no atributo de tooltip do card) — em vez de cortar
                com reticências, damos 2 linhas de altura e deixamos rolar para ler o resto. */}
              <div
                className="h-8 overflow-y-auto text-xs leading-snug text-muted-foreground"
                title={titleSpec || undefined}
              >
                {title}
              </div>
            </div>
          ) : (
            <div
              className="h-10 overflow-y-auto text-sm leading-snug text-foreground"
              title={titleSpec || undefined}
            >
              {title}
            </div>
          )}
          {ai?.tags?.length ? <LotTags tags={ai.tags} onEdit={onEditTags} /> : null}
          <div className="mt-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span
              className={`font-semibold ${lot.liveStatus === "loading" ? "text-muted-foreground" : "text-primary"}`}
              title="Valor atual"
            >
              Atual {currentPrice || "sem valor"}
            </span>
            <LiveStatusMark status={lot.liveStatus} />
            {lot.nextBid ? (
              <span
                className="rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground"
                title="Próximo lance mínimo"
              >
                Próximo {lot.nextBid}
              </span>
            ) : null}
            {/* Meu lance vai para a linha de baixo (quebra o flex-wrap). */}
            {lot.myBid ? <span className="w-full" aria-hidden="true" /> : null}
            {lot.myBid ? (
              <span
                className="rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground"
                title="Meu lance"
              >
                Meu lance {lot.myBid}
              </span>
            ) : null}
            {hasBid ? (
              <span
                className={
                  winning
                    ? "rounded bg-green-500/15 px-1.5 py-0.5 font-medium text-green-600 dark:text-green-400"
                    : "rounded bg-red-500/15 px-1.5 py-0.5 font-medium text-red-600 dark:text-red-400"
                }
              >
                {bidStatus}
              </span>
            ) : null}
            {/* "Possível lixo": parecido (por palavras-chave do título) com um lote já excluído.
              Nunca esconde nada sozinho — só avisa; o usuário decide se exclui também. Clicável
              quando `onDismissTrash` existe: "isto não é lixo" nega os termos que causaram o
              casamento, some o badge NA HORA (aqui) e ensina o modelo pra qualquer lote futuro. */}
            {possibleTrash ? (
              onDismissTrash && possibleTrash.source !== "ai-visual" ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDismissTrash();
                  }}
                  className="rounded bg-orange-500/15 px-1.5 py-0.5 font-medium text-orange-600 hover:bg-orange-500/25 dark:text-orange-400"
                  title={`${trashBadgeTitle(possibleTrash)} — clique se isto NÃO for lixo`}
                >
                  {trashBadgeLabel(possibleTrash)} ✕
                </button>
              ) : (
                <span
                  className="rounded bg-orange-500/15 px-1.5 py-0.5 font-medium text-orange-600 dark:text-orange-400"
                  title={trashBadgeTitle(possibleTrash)}
                >
                  {trashBadgeLabel(possibleTrash)}
                </span>
              )
            ) : null}
            {/* "Ficar de olho": este lote casa com um disco que o usuário marcou como compra muito
              em vista. Confiante (≥ 80% ou confirmado) = selo cheio; abaixo disso, "?" com ✓/✕ para
              confirmar ou descartar (aprendido por lote). Mostra o valor atual × teto quando há. */}
            {lookout?.hit
              ? (() => {
                  const hit = lookout.hit;
                  const sure = hit.confirmed || hit.score >= LOOKOUT_CONFIDENT_MIN;
                  const vs = priceVsCeiling(parsePrice(currentPrice ?? ""), lookout.maxPrice);
                  return (
                    <span
                      className="inline-flex items-center gap-1 rounded bg-fuchsia-500/15 px-1.5 py-0.5 font-medium text-fuchsia-700 dark:text-fuchsia-300"
                      title={`De olho: ${hit.label} (${Math.round(hit.score * 100)}%${hit.confirmed ? ", confirmado" : ""})`}
                    >
                      <Binoculars className="h-3 w-3" aria-hidden="true" />
                      De olho{sure ? "" : "?"} · {Math.round(hit.score * 100)}%
                      {vs === "under" ? (
                        <span className="text-green-600 dark:text-green-400">· abaixo do teto</span>
                      ) : vs === "over" ? (
                        <span className="text-red-600 dark:text-red-400">· acima do teto</span>
                      ) : null}
                      {onResolveLookout && !hit.confirmed && !sure ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onResolveLookout("confirm");
                          }}
                          className="rounded px-1 hover:bg-fuchsia-500/25"
                          aria-label="Confirmar: é o disco que estou de olho"
                          title="É este disco"
                        >
                          ✓
                        </button>
                      ) : null}
                      {onResolveLookout ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onResolveLookout("dismiss");
                          }}
                          className="rounded px-1 hover:bg-fuchsia-500/25"
                          aria-label="Descartar: não é o disco que estou de olho"
                          title="Não é este disco"
                        >
                          ✕
                        </button>
                      ) : null}
                    </span>
                  );
                })()
              : null}
            {showDate && lot.dayKey ? <span>{lot.dayKey}</span> : null}
            {lot.time ? <span>{lot.time}</span> : null}
            {lot.uf ? <span>{lot.uf}</span> : null}
            {/* Demanda (visualizações · lances) do catálogo — sinaliza lote "quente". */}
            {demand && (demand.views != null || demand.bids != null || demand.at) ? (
              <span
                className={`rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground ${
                  isDemandStale(demand.at) ? "opacity-60" : ""
                }`}
                title={`Demanda: visualizações · lances${
                  demandAgeLabel(demand.at)
                    ? ` — lido ${demandAgeLabel(demand.at)}`
                    : " — ainda não lido no catálogo"
                }`}
              >
                {`👁 ${demand.views ?? "—"} · 🔨 ${demand.bids ?? "—"}`}
              </span>
            ) : null}
            {/* Estado de conservação (Disco/Capa/Faixa/encarte) numa linha própria. */}
            {condition && (condition.media || condition.sleeve || condition.insert !== null) ? (
              <>
                <span className="w-full" aria-hidden="true" />
                <ConditionBadges condition={condition} />
              </>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant={lot.watched ? "default" : "outline"}
              title={lot.watched ? "Vigiando — clique para parar" : "Vigiar este lote"}
              onClick={onToggle}
              disabled={busy}
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : lot.watched ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
              <span className="sr-only">{lot.watched ? "Parar de vigiar" : "Vigiar"}</span>
            </Button>
            {onToggleFollow ? (
              <Button
                size="sm"
                variant={followed ? "secondary" : "ghost"}
                title={followed ? "Acompanhando — clique para parar" : "Acompanhar este lote"}
                aria-pressed={!!followed}
                onClick={onToggleFollow}
              >
                <Star
                  className={`h-4 w-4 ${followed ? "fill-yellow-400 text-yellow-400" : "text-muted-foreground"}`}
                />
                <span className="sr-only">{followed ? "Parar de acompanhar" : "Acompanhar"}</span>
              </Button>
            ) : null}
            <LotBidScheduleButton lot={lot} className="h-9 w-9" />
            {onToggleLookout ? (
              <Button
                size="sm"
                variant={lookout?.on ? "secondary" : "ghost"}
                onClick={onToggleLookout}
                aria-pressed={Boolean(lookout?.on)}
                aria-label={lookout?.on ? "Parar de ficar de olho" : "Ficar de olho"}
                title={
                  lookout?.on
                    ? "De olho — clique para desmarcar"
                    : "Ficar de olho — compra muito em vista: destaca este disco quando reaparecer"
                }
              >
                <Binoculars
                  className={`h-4 w-4 ${lookout?.on ? "text-fuchsia-600 dark:text-fuchsia-400" : "text-muted-foreground"}`}
                />
              </Button>
            ) : null}
            {lot.id ? <LotEditionButton lotId={lot.id} title={lot.title} /> : null}
            {lot.id ? (
              <ReevaluateIconButton
                lot={{
                  id: lot.id,
                  title: lot.title,
                  price: lot.price,
                  house: lot.house,
                  image: lot.image,
                }}
              />
            ) : null}
            <Button size="sm" variant="ghost" asChild>
              <a
                href={lotOpenUrl(lot.url, lot.title, lot.lote)}
                target="_blank"
                rel="noreferrer"
                aria-label="Abrir lote no leiloeiro"
              >
                <ExternalLink className="h-4 w-4" />
              </a>
            </Button>
            {onExclude ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={onExclude}
                aria-label="Excluir lote (nunca mais aparece)"
                title="Excluir lote — some para sempre e ajuda a sinalizar parecidos"
              >
                <Trash2 className="h-4 w-4 text-muted-foreground" />
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}

export type LotCardProps = ComponentProps<typeof LotCardDesktop>;

/**
 * Cartão de lote. Abaixo de `sm` (celular) renderiza o cartão compacto + cartão aberto
 * (`LotCardMobile`); de `sm` em diante é exatamente o `LotCardDesktop` de sempre. No servidor
 * e na hidratação `useIsMobile()` é `false`, então o HTML inicial é o do desktop.
 */
export function LotCard(props: LotCardProps) {
  const mobile = useIsMobile();
  return mobile ? <LotCardMobile {...props} /> : <LotCardDesktop {...props} />;
}
