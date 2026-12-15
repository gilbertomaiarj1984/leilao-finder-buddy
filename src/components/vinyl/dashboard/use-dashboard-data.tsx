import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  hiddenByDayCodec,
  localDayKey,
  setCodec,
  shiftSavedDayTab,
  usePersistedScroll,
  usePersistedState,
} from "@/lib/persisted-state";
import { toast } from "sonner";

import {
  bidMatchesSearch,
  watchedDateToKey,
  watchedMatchesSearch,
  type HouseStats,
} from "@/components/vinyl/grouping";
import { useAnalyzeScope } from "@/components/vinyl/use-ai-actions";
import { useTodayUnsold } from "@/components/vinyl/use-today-unsold";
import { effectiveTextRules } from "@/lib/condition-text";
import { type Condition, parseConditionFromText } from "@/lib/grading";
import {
  parseAiAlbum,
  toLotAi,
  toLotMarket,
  withConditionAnchor,
  type LotAi,
  type LotMarket,
} from "@/components/vinyl/ai-score-utils";
import { getAiMode, repriceLotAi, runAiident, setLotTags } from "@/lib/ai.functions";
import { applyCollectionDecision, dismissCollectionMatchTerms } from "@/lib/collection.functions";
import {
  enrichLotes,
  getLotDetails,
  getSoldLots,
  getVerifiedHouses,
  getVinylLots,
  runCondition,
  runGalleryscan,
  scrapeVinylChunk,
  setVerifiedHouses,
  changeWatchedPrefs,
} from "@/lib/leiloesbr.functions";
import type { AiProvider } from "@/lib/ai-provider";
import { resolveLotEdition } from "@/lib/album-edition";
import { toggleWatch } from "@/lib/leiloesbr-watch.functions";
import type { WatchedPrefsOp } from "@/lib/watched-prefs";
import { attachLookout, setLookoutLink, toggleLookout } from "@/lib/lookout.functions";
import {
  lookoutCandidates,
  LOOKOUT_CONFIDENT_MIN,
  matchLookoutForLot,
  similarLookoutItems,
  type LookoutHit,
  type LookoutItem,
  type LookoutLinks,
} from "@/lib/lookout-match";
import { useBidCoveredAlerts } from "@/lib/bid-alerts";
import type { CollectionItem } from "@/lib/collection.server";
import { dismissPossibleTrash, excludeLot } from "@/lib/lot-exclusion.functions";
import { possibleTrashWithVinylCheck } from "@/lib/vinyl-check";
import {
  conditionMap,
  demandMap,
  lotIdentityMap,
  ownedAutoMap,
  ownedHitFromResolution,
} from "@/lib/lot-insight-build";
import {
  BIDS_ACCUM_STORAGE_KEY,
  saveAccum,
  WATCHED_ACCUM_STORAGE_KEY,
  withBidsAsWatched,
} from "@/lib/watched-accum";
import {
  bidIsCovered,
  bidIsWinning,
  extractArtist,
  isCompactsBundle,
  isDiscBundle,
  LOTE_LABEL,
  normalizeForMatch,
  parsePrice,
  searchRelevance,
  titleCase,
  type VinylLot,
} from "@/lib/vinyl-parse";
import { priceRoseSinceEval } from "@/lib/ai-reprice";
import { buildOwnedCandidates } from "@/lib/collector-profile";
import {
  ownedSignatureFromLot,
  resolveOwned,
  type CollectionLinks,
  type LotIdentity,
  type OwnedFeedback,
  type OwnedHit,
  type OwnedResolution,
} from "@/lib/wantlist-match";
import {
  useAiProviderQuery,
  useAnalyticsAliasesQuery,
  useCollectionFeedbackQuery,
  useCollectionLinksQuery,
  useCollectionKeywordDenylistQuery,
  useCollectionQuery,
  useExcludedLotsQuery,
  useNotVinylMarksQuery,
  useTrashDenylistQuery,
  useCollectorInterests,
  useHomeLotAiQuery,
  useHomeLotConditionQuery,
  useHomeLotIdentQuery,
  useAiPanelQuery,
  useHomeLotMarketQuery,
  useLotsQuery,
  useLotsRangeQueries,
  useLookoutLinksQuery,
  useLotEditionsQuery,
  useLookoutQuery,
  patchLotsCaches,
  useBidsQuery,
  useWatchedQuery,
  useWatchedPrefsQuery,
  queryKeys,
} from "@/lib/queries";
import {
  BAR_PAGES,
  buildBarDays,
  DAY_PAGE,
  isFutureDay,
  TODAY_INDEX,
  TODAY_PAGE,
} from "@/lib/day-bar";
import { isHotLot } from "@/lib/lot-demand";
import { filterLiveTargets } from "@/lib/live-targets";

/** Tamanho de cada bloco da busca de detalhes (peca.asp) — o servidor aceita até 100. */
const LOT_DETAILS_CHUNK = 50;

type LotDetailsMap = Record<
  string,
  { currentValue?: string; nextBid?: string; sold?: string; bids?: number; at?: number }
>;

/** Dia de hoje (fuso local) no formato das chaves de dia do app (`yyyy-mm-dd`). */
function localTodayKey(): string {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${mm}-${dd}`;
}

/** Junta os blocos da busca de detalhes num só mapa por `id` (estável: fora do componente). */
function combineLotDetails(
  results: { data?: LotDetailsMap; dataUpdatedAt?: number }[],
): LotDetailsMap {
  const out: LotDetailsMap = {};
  for (const r of results)
    if (r.data)
      for (const [id, d] of Object.entries(r.data)) out[id] = { ...d, at: r.dataUpdatedAt };
  return out;
}

/** "26/08 às 14:30" no fuso de São Paulo, ou "" quando não há data. */
export function formatUpdatedAt(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const fmt = new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
  return fmt.format(date).replace(", ", " às ");
}

// Mede a altura de um elemento ao vivo via `ResizeObserver`, reanexando sozinho quando o nó
// muda (cobre conteúdo condicional, ex.: só monta depois que `lots` carrega).
function useMeasuredHeight() {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeight(entry.contentRect.height);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, height] as const;
}

/**
 * Estado, queries, derivações e mutações da tela inicial (`VinylDashboard`). Separado da
 * renderização para cada parte caber numa leitura; a tela consome o objeto devolvido.
 */
export function useDashboardData() {
  // Esconder/mostrar o topo é MANUAL — botão `MobileTopToggle` (agora visível também no
  // desktop) — desde que a versão anterior por scroll (`useHideOnScroll`) ficava piscando
  // (recálculo de altura de um `sticky` durante a transição realimentava a lógica de
  // direção do scroll). No desktop, esconder recolhe tudo MENOS a lista de dias/abas
  // (`TabsList`) — ela fica de fora do `HideableBar` colapsável, sempre visível, pra sempre
  // dar pra trocar de dia/Vigiados/Lances mesmo com o resto escondido.
  const [barsHidden, setBarsHidden] = usePersistedState("home-bars-hidden", false);
  // Altura real de cada parte do header sticky, medida ao vivo — as barras sticky internas
  // (dia/casas, seções de Vigiados/Lances) usam a soma como `top` para colar logo abaixo do
  // que estiver visível no momento, em vez de ficarem escondidas atrás. A `ref` fica no
  // CONTEÚDO de cada parte (altura natural estável), não no wrapper que esconde/mostra
  // (`HideableBar`) — senão o ResizeObserver ficaria medindo a própria transição de altura
  // dele.
  const [headerRef, headerHeight] = useMeasuredHeight();
  const [tabsBarRef, tabsBarHeight] = useMeasuredHeight();
  const stickyBelowHeader = { top: tabsBarHeight + (barsHidden ? 0 : headerHeight) };

  const [tab, setTab] = useState<string>(`day-${TODAY_INDEX}`);
  // Aba/página da barra de dias persistidas (recarregar ou reabrir o site volta ao mesmo lugar).
  // `savedOn` permite reapontar `day-N` para o mesmo dia quando a data virou.
  const [savedNav, setSavedNav, navHydrated] = usePersistedState<{
    tab: string;
    dayPage: number;
    savedOn: string;
  } | null>("home-nav", null);
  const [navReady, setNavReady] = useState(false);
  // Página (de 5 dias) da barra de dias em exibição e as já visitadas: as páginas de histórico
  // e futuro só são buscadas (`useLotsRangeQueries`) depois de abertas pela primeira vez.
  const [dayPage, setDayPageState] = useState<number>(TODAY_PAGE);
  const [visitedPages, setVisitedPages] = useState<number[]>([TODAY_PAGE]);
  const setDayPage = (page: number) => {
    setDayPageState(page);
    setVisitedPages((cur) => (cur.includes(page) ? cur : [...cur, page]));
  };
  useEffect(() => {
    if (!navHydrated) return;
    if (savedNav && typeof savedNav.tab === "string") {
      const today = localDayKey();
      const restoredTab = shiftSavedDayTab(
        savedNav.tab,
        savedNav.savedOn,
        today,
        BAR_PAGES * DAY_PAGE,
      );
      const dayMatch = /^day-(\d+)$/.exec(restoredTab);
      const page =
        savedNav.savedOn === today && Number.isInteger(savedNav.dayPage)
          ? savedNav.dayPage
          : dayMatch
            ? Math.floor(Number(dayMatch[1]) / DAY_PAGE)
            : TODAY_PAGE;
      const safePage = Math.max(0, Math.min(BAR_PAGES - 1, page));
      setTab(restoredTab);
      setDayPage(safePage);
    }
    setNavReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navHydrated]);
  useEffect(() => {
    if (!navReady) return;
    setSavedNav({ tab, dayPage, savedOn: localDayKey() });
  }, [navReady, tab, dayPage, setSavedNav]);
  // Alvo (via portal) para a barra de controles do dia (Vigiados/Lances/Analisar/casas),
  // renderizada dentro do header — acima da lista de dias — em vez de sticky abaixo dele.
  const [dayBarHost, setDayBarHost] = useState<HTMLDivElement | null>(null);
  // Alvo (via portal) no fim do painel flutuante de casas (desktop): botão "Exportar dia".
  const [navFooterHost, setNavFooterHost] = useState<HTMLDivElement | null>(null);
  // Alvo (via portal) para o botão "Incluir/Ocultar finalizados", renderizado ao final da
  // faixa de dias (depois de "Lances"), em vez de junto com a barra de controles do dia.
  const [finishedToggleHost, setFinishedToggleHost] = useState<HTMLDivElement | null>(null);
  // Alvo (via portal) para o modo/provedor de IA + "Atualizar tudo", que vivem na MESMA
  // barra do rodapé global (Footer.tsx, montado no __root.tsx) — não um <footer> próprio.
  const [footerExtraHost, setFooterExtraHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setFooterExtraHost(document.getElementById("footer-extra"));
  }, []);
  const [artistFilter, setArtistFilter] = usePersistedState<string>("home-artist-filter", "");
  // A busca só roda ao confirmar (Enter/botão) — evita filtrar a lista a cada tecla. O rascunho
  // digitado vive isolado em `LotSearchBox` para não re-renderizar esta árvore inteira a cada
  // tecla (era isso que travava a digitação, mesmo já não filtrando em tempo real).
  const [search, setSearch] = usePersistedState<string>("home-search", "");
  const [bidsViewDay, setBidsViewDay] = usePersistedState<string | null>(
    "home-bids-view-day",
    null,
  );
  // Estado de abertura dos grupos por dia na aba geral de Lances (chave = dayKey). Sem override
  // explícito, o dia atual (days[0]) começa aberto e os demais fechados — só grava aqui quando
  // o usuário clica, então o padrão segue acompanhando qual é "hoje" mesmo com o passar dos dias.
  const [bidsDayOpen, setBidsDayOpen] = usePersistedState<Record<string, boolean>>(
    "home-bids-day-open",
    {},
  );
  const [showFinishedDays, setShowFinishedDays] = usePersistedState<Set<string>>(
    "home-show-finished",
    new Set(),
    setCodec,
  );
  const toggleShowFinished = (day: string) =>
    setShowFinishedDays((prev) => {
      const next = new Set(prev);
      if (next.has(day)) next.delete(day);
      else next.add(day);
      return next;
    });
  // Estado por casa (chave `${dia}|${casa}`): casas iniciam fechadas.
  const [openHouses, setOpenHouses] = usePersistedState<Set<string>>(
    "home-open-houses",
    new Set(),
    setCodec,
  );
  const [houseArtist, setHouseArtist] = usePersistedState<Record<string, string>>(
    "home-house-artist",
    {},
  );
  const [housePrice, setHousePrice] = usePersistedState<Record<string, string>>(
    "home-house-price",
    {},
  );
  const toggleHouse = (key: string) =>
    setOpenHouses((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  /** Fecha de uma vez todas as casas de um dia (grade principal). */
  const closeAllHouses = (day: string) =>
    setOpenHouses((prev) => new Set([...prev].filter((key) => !key.startsWith(`${day}|`))));
  // Seções de casa em Vigiados/Lances (dia e geral) não tinham como recolher — ficavam
  // sempre abertas. Aqui o padrão é o OPOSTO do `openHouses` acima: a casa começa ABERTA e
  // só entra neste set quando o usuário fecha (chave livre, cada tela usa seu prefixo:
  // `watched-day|`, `bids-day|`, `watched|`, `bids|`).
  // Filtro pelos badges de casa/catálogo/artista (vigia / lance ganhando / lance coberto),
  // único para o app todo (abas de dia, Vigiados do dia e aba Vigiados); clicar de novo limpa.
  // Seleção múltipla (OU): vazio = sem filtro.
  const [statFilterRaw, setStatFilterRaw] = usePersistedState<Set<string>>(
    "home-stat-filter",
    new Set(),
    setCodec,
  );
  const statFilter = statFilterRaw as ReadonlySet<keyof HouseStats>;
  const setStatFilter = setStatFilterRaw as unknown as Dispatch<
    SetStateAction<ReadonlySet<keyof HouseStats>>
  >;
  const clearStatFilter = () => setStatFilter(new Set());
  const toggleStatFilter = (key: keyof HouseStats) =>
    setStatFilter((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const [closedHouseSections, setClosedHouseSections] = usePersistedState<Set<string>>(
    "home-closed-sections",
    new Set(),
    setCodec,
  );
  const toggleHouseSection = (key: string) =>
    setClosedHouseSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const closeAllHouseSections = (keys: string[]) =>
    setClosedHouseSections((prev) => new Set([...prev, ...keys]));
  const openAllHouseSections = (keys: string[]) =>
    setClosedHouseSections((prev) => new Set([...prev].filter((key) => !keys.includes(key))));
  // Vigiados: casas ocultas (só some da tela, os vigiados seguem salvos) e lotes acompanhados
  // (sobem para o painel "Acompanhando", com o pregão da casa). Ficam no navegador (por aparelho).
  // "Ocultar" vale só para o dia em que foi feito: guardamos casa → dia (YYYY-MM-DD) e a casa
  // volta sozinha no dia seguinte (se tiver leilão de novo).
  const [hiddenOnDay, setHiddenOnDay, hiddenHydrated] = usePersistedState<Record<string, string>>(
    "watched-hidden-houses-by-day",
    {},
    hiddenByDayCodec,
  );
  const hiddenToday = localDayKey();
  const hiddenHouses = useMemo(
    () =>
      new Set(
        Object.entries(hiddenOnDay)
          .filter(([, day]) => day === hiddenToday)
          .map(([house]) => house),
      ),
    [hiddenOnDay, hiddenToday],
  );
  const [followedIds, setFollowedIds, followedHydrated] = usePersistedState<Set<string>>(
    "watched-followed-lots",
    new Set(),
    setCodec,
  );
  // Sincronia entre aparelhos: o servidor (`app_state.watched_prefs`) é a fonte; o que está no
  // aparelho (`usePersistedState` acima) é cache de leitura instantânea. Cada mudança é uma
  // operação pequena e atômica (`changeWatchedPrefs`), então celular e desktop não se sobrescrevem.
  // Ao abrir/voltar ao app, o que veio do servidor substitui o cache — exceto enquanto há envio
  // pendente (evita a marcação "piscar"). Erro de leitura: mantém o que há no aparelho.
  const prefsQuery = useWatchedPrefsQuery();
  const runChangePrefs = useServerFn(changeWatchedPrefs);
  const prefsPending = useRef(0);
  // Cada aparelho sobe UMA vez o que já tinha guardado (a 1ª abertura depois da atualização), mesmo
  // se o servidor já tiver coisas de outro aparelho — `merge` só soma, nunca apaga. Depois disso o
  // servidor manda.
  const [prefsMigrated, setPrefsMigrated, migratedHydrated] = usePersistedState(
    "watched-prefs-migrated",
    false,
  );
  const sendPrefsOp = (op: WatchedPrefsOp) => {
    prefsPending.current += 1;
    void runChangePrefs({ data: { op } })
      .then((fresh) => queryClient.setQueryData(queryKeys.watchedPrefs, fresh))
      .catch((error: unknown) =>
        toast.error(
          `Não foi possível sincronizar com os outros aparelhos: ${(error as Error)?.message ?? ""}`,
        ),
      )
      .finally(() => {
        prefsPending.current -= 1;
      });
  };
  const serverPrefs = prefsQuery.data;
  useEffect(() => {
    if (!serverPrefs || prefsPending.current > 0) return;
    if (!migratedHydrated || !followedHydrated || !hiddenHydrated) return;
    if (!prefsMigrated) {
      setPrefsMigrated(true);
      if (followedIds.size > 0 || Object.keys(hiddenOnDay).length > 0) {
        sendPrefsOp({
          t: "merge",
          followed: [...followedIds],
          hidden: hiddenOnDay,
          at: new Date().toISOString(),
        });
        return;
      }
    }
    setFollowedIds((cur) => {
      const next = Object.keys(serverPrefs.followed);
      return cur.size === next.length && next.every((id) => cur.has(id)) ? cur : new Set(next);
    });
    setHiddenOnDay((cur) =>
      JSON.stringify(cur) === JSON.stringify(serverPrefs.hidden) ? cur : serverPrefs.hidden,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reage só ao que chega do servidor
  }, [serverPrefs, migratedHydrated, followedHydrated, hiddenHydrated]);
  const hideHouse = (house: string) => {
    const day = localDayKey();
    setHiddenOnDay((prev) => ({ ...prev, [house]: day }));
    sendPrefsOp({ t: "hide", house, day });
  };
  const showHouse = (house: string) => {
    setHiddenOnDay((prev) => Object.fromEntries(Object.entries(prev).filter(([h]) => h !== house)));
    sendPrefsOp({ t: "show", house });
  };
  const showAllHouses = () => {
    setHiddenOnDay({});
    sendPrefsOp({ t: "showAll" });
  };
  const toggleFollow = (lotId: string) => {
    const on = !followedIds.has(lotId);
    setFollowedIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(lotId);
      else next.delete(lotId);
      return next;
    });
    sendPrefsOp(
      on ? { t: "follow", id: lotId, at: new Date().toISOString() } : { t: "unfollow", id: lotId },
    );
  };
  // Casas já verificadas (chave `${dia}|${casa}`): marcador verde que move a casa
  // para a seção "Já verificadas" no fim da lista. PERSISTE no servidor (app_state,
  // via getVerifiedHouses/setVerifiedHouses) — antes ficava só no localStorage do
  // navegador, que se perdia ao trocar de dispositivo/navegador ou usar a URL de
  // preview (outra origem). O localStorage vira só um cache local (leitura instantânea).
  const [verifiedHouses, setVerifiedSet] = useState<Set<string>>(new Set());
  const setHouseArtistFor = (key: string, value: string) =>
    setHouseArtist((prev) => ({ ...prev, [key]: value }));
  const setHousePriceFor = (key: string, value: string) =>
    setHousePrice((prev) => ({ ...prev, [key]: value }));
  const queryClient = useQueryClient();
  const fetchLots = useServerFn(getVinylLots);
  const runToggle = useServerFn(toggleWatch);
  const runChunk = useServerFn(scrapeVinylChunk);
  const runGalleryscanFn = useServerFn(runGalleryscan);
  const runEnrich = useServerFn(enrichLotes);
  const runConditionFn = useServerFn(runCondition);
  const runAiidentFn = useServerFn(runAiident);
  const fetchVerified = useServerFn(getVerifiedHouses);
  const saveVerified = useServerFn(setVerifiedHouses);
  const fetchLotDetails = useServerFn(getLotDetails);
  const runRepriceLotAi = useServerFn(repriceLotAi);
  const fetchSoldLots = useServerFn(getSoldLots);
  const runSaveTags = useServerFn(setLotTags);
  const fetchAiMode = useServerFn(getAiMode);
  const runApplyDecision = useServerFn(applyCollectionDecision);
  const runToggleLookout = useServerFn(toggleLookout);
  const runSetLookoutLink = useServerFn(setLookoutLink);
  const runAttachLookout = useServerFn(attachLookout);
  const runDismissCollectionMatch = useServerFn(dismissCollectionMatchTerms);
  const runExcludeLot = useServerFn(excludeLot);
  const runDismissTrash = useServerFn(dismissPossibleTrash);

  const baseLots = useLotsQuery();
  // `days` do servidor = hoje..+4 (janela padrão); hoje é o primeiro.
  const todayKey = baseLots.data?.days[0] ?? null;
  const barDays = useMemo(() => (todayKey ? buildBarDays(todayKey) : []), [todayKey]);
  const rangeQueries = useLotsRangeQueries(
    Array.from({ length: BAR_PAGES }, (_, page) =>
      page === TODAY_PAGE || !barDays.length || !visitedPages.includes(page)
        ? null
        : { from: barDays[page * DAY_PAGE]!, to: barDays[page * DAY_PAGE + DAY_PAGE - 1]! },
    ),
  );
  const rangeStamp = rangeQueries.map((q) => q.dataUpdatedAt).join(",");
  // Mescla a janela padrão com as páginas de histórico/futuro carregadas — o resto da tela lê
  // `lots.data.lots` sem saber de onde cada lote veio.
  const mergedLots = useMemo(() => {
    if (!baseLots.data) return baseLots.data;
    const byId = new Map<string, VinylLot>();
    for (const q of rangeQueries) for (const lot of q.data?.lots ?? []) byId.set(lot.id, lot);
    for (const lot of baseLots.data.lots) byId.set(lot.id, lot);
    return { ...baseLots.data, lots: [...byId.values()] };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rangeStamp` representa `rangeQueries`
  }, [baseLots.data, rangeStamp]);
  const lots = { ...baseLots, data: mergedLots };
  const pageLoading = rangeQueries.some((q) => q.isLoading);
  // Vigiados/lances "vistos" na janela de dias: a conta do LeilõesBR (l=8/l=4) pode parar de
  // trazer um lote assim que o leilão termina — igual à listagem pública, que já "some" um
  // leilão que ficou ao vivo. Sem isso, o card do vigiado/lance (e a tarja "Vendido" que ele
  // carrega) desaparecia da tela assim que o leilão acabava, mesmo ainda sendo "hoje". Por
  // isso o `queryFn` MESCLA (nunca substitui) num acumulador local (`mergeWatchedAccum`,
  // `@/lib/watched-accum`): cada fetch novo entra por `id`, e um item só sai quando (a) o
  // usuário desvigia explicitamente (`toggle.onSuccess` remove na hora, ver abaixo), (b) o
  // dia dele já saiu da janela de dias do app — poda que evita crescimento sem limite numa
  // sessão longa — ou (c) ele sumiu do fetch fresco e o leilão ainda não terminou (vigia
  // removida fora do app, ex. direto no site do LeilõesBR). Persistido em `localStorage` — um
  // `useRef` puro some ao recarregar a
  // página/fechar a aba, o que fazia os vigiados "sumirem depois de um tempo" mesmo sem o
  // usuário ter desvigiado nada. ⚠️ A rota `/analise` lê a MESMA chave de query
  // (`queryKeys.watched`/`queryKeys.bids`, compartilhada no `QueryClient` do app inteiro) —
  // ela usa esta MESMA função, senão a versão dela (sem mesclar) sobrescreve o acumulado
  // desta rota ao navegar entre as duas.
  const {
    query: watched,
    accumRef: watchedAccumRef,
    refetchFresh: refetchWatchedFresh,
  } = useWatchedQuery();
  const { query: bids, accumRef: bidsAccumRef, refetchFresh: refetchBidsFresh } = useBidsQuery();
  // Avaliações da IA (score/raridade/oportunidade) e interesses do usuário: alimentam o
  // badge de nota no canto do card. Best-effort — sem avaliação, o card fica como hoje.
  // Na home vêm em duas partes (janela primeiro, resto depois — `useScopedLotRows`, v0.155.0).
  // Escalonado (v0.213.0): a lista de lotes vai na frente; IA e identificação logo depois;
  // mercado e estado só quando essas chegam (as 4 tabelas somam ≈1 MB).
  const lotsReady = baseLots.data !== undefined;
  const lotAiQuery = useHomeLotAiQuery(lotsReady);
  // Identificação simplificada (artista/álbum/ano) — roda para TODOS os lotes, barata.
  // Alimenta a exibição, a busca e o filtro por artista, priorizada sobre o título.
  const lotIdentQuery = useHomeLotIdentQuery(lotsReady);
  // Modo da IA automática (controla o gasto de créditos). Fonte da verdade é o servidor.
  const aiModeQuery = useQuery({
    queryKey: queryKeys.aiMode,
    queryFn: () => fetchAiMode(),
    staleTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const aiMode: "off" | "all" | "watched" = aiModeQuery.data ?? "watched";

  // Provedor de IA PADRÃO (Claude/Gemini). Fonte da verdade é o servidor (`app_state`).
  const aiProviderQuery = useAiProviderQuery();
  const aiProvider: AiProvider = aiProviderQuery.data ?? "anthropic";
  // Análise SOB DEMANDA (botões por dia/casa) — laço e avisos em `use-ai-actions.ts`.
  const { analyzing, analyzeScope } = useAnalyzeScope();
  const aiById = useMemo(() => {
    const map = new Map<string, LotAi>();
    for (const r of lotAiQuery.data ?? []) map.set(r.id, toLotAi(r));
    return map;
  }, [lotAiQuery.data]);
  // Álbum RESOLVIDO por lote: prefere a avaliação completa (`lot_ai`); senão a
  // identificação simplificada (`lot_ident`). Usado na exibição, busca e no artista efetivo.
  const albumById = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of lotIdentQuery.data ?? []) if (r.album) map.set(r.id, r.album);
    for (const r of lotAiQuery.data ?? []) if (r.album) map.set(r.id, r.album);
    return map;
  }, [lotIdentQuery.data, lotAiQuery.data]);
  const albumFor = (lot: { id: string }): string | null => albumById.get(lot.id) ?? null;
  // Aviso (toast) quando um lote com lance vira "Coberto" — só com o app aberto, ver
  // `@/lib/bid-alerts`.
  useBidCoveredAlerts(bids.data, (id) => albumById.get(id) ?? null);
  // Artista efetivo: o identificado pela IA (parte antes do "-") quando existir, senão o
  // artista heurístico do título. Alimenta o agrupamento e o filtro "por artista".
  const effectiveArtist = (lot: { id: string; artist: string; title?: string }): string => {
    // Lote de vários discos vem primeiro: agrupa como "Lote" mesmo que a IA tenha
    // arriscado um álbum específico para o conjunto.
    // Conjunto de compactos avulsos (vários artistas) não é "Lote": vai para os não classificados.
    if (isCompactsBundle(lot.title ?? "")) return "";
    if (isDiscBundle(lot.title ?? "") || lot.artist === LOTE_LABEL) return LOTE_LABEL;
    const parsed = parseAiAlbum(albumById.get(lot.id) ?? null).artist;
    return parsed ? titleCase(parsed) : lot.artist;
  };
  // Perfil do colecionador: interesses digitados + artistas do De olho.
  const { matcher: matchesInterest } = useCollectorInterests();
  const secondaryReady = lotAiQuery.isSettled && lotIdentQuery.isSettled;
  const lotMarketQuery = useHomeLotMarketQuery(secondaryReady);
  const lotEditionsQuery = useLotEditionsQuery();
  const aiPanelQuery = useAiPanelQuery();
  const marketById = useMemo(() => {
    const map = new Map<string, LotMarket>();
    for (const r of lotMarketQuery.data ?? []) map.set(r.id, toLotMarket(r));
    return map;
  }, [lotMarketQuery.data]);
  // Junta a avaliação (por id) com o "casa com meus interesses" (calculado do título).
  // Chamado por lote em todo render: cacheia o objeto (estável por lote) para o `React.memo` do
  // `LotCard` funcionar. O mapa recomeça vazio quando as avaliações ou os interesses mudam.
  const aiCache = useMemo(
    () => new Map<string, LotAi | undefined>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [aiById, matchesInterest],
  );
  const aiFor = (lot: { id: string; title?: string }): LotAi | undefined => {
    if (aiCache.has(lot.id)) return aiCache.get(lot.id);
    const base = aiById.get(lot.id);
    const ai = base ? { ...base, matchesInterests: matchesInterest(lot.title ?? "") } : undefined;
    aiCache.set(lot.id, ai);
    return ai;
  };
  // Estado de conservação (Disco/Capa). Prioriza o CACHE do servidor (`lot_condition`,
  // alimentado pelo descritivo do catálogo — mais rico); cai no parse do TÍTULO quando não
  // há linha no cache ainda (ou ela ficou indefinida).
  const lotConditionQuery = useHomeLotConditionQuery(secondaryReady);
  const conditionById = useMemo(
    () => conditionMap(lotConditionQuery.data),
    [lotConditionQuery.data],
  );
  // Regras de texto do painel de IA (expressões do usuário + as do app não desligadas).
  const textRules = useMemo(
    () => effectiveTextRules(aiPanelQuery.data?.rules, aiPanelQuery.data?.disabledRules),
    [aiPanelQuery.data],
  );
  // Os dois helpers abaixo são chamados por lote em todo render. Sem cache, cada chamada refaz o
  // parse do título e devolve um objeto NOVO, o que anula o `React.memo` do `LotCard`. Os mapas são
  // recriados (vazios) só quando as entradas mudam; dentro de uma geração o resultado é estável.
  const conditionFallbackCache = useMemo(
    () => new Map<string, Condition>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [textRules],
  );
  const conditionFor = (lot: { id?: string; title?: string }): Condition => {
    const cached = lot.id ? conditionById.get(lot.id) : undefined;
    if (cached) return cached;
    const key = `${lot.id ?? ""}|${lot.title ?? ""}`;
    let c = conditionFallbackCache.get(key);
    if (!c) {
      c = parseConditionFromText(lot.title ?? "", textRules);
      conditionFallbackCache.set(key, c);
    }
    return c;
  };
  // Mercado com a âncora de preço da CONDIÇÃO do lote (sugerido do Discogs para o estado dele).
  const marketCache = useMemo(
    () => new Map<string, LotMarket | undefined>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [marketById, conditionById, textRules, aiPanelQuery.data],
  );
  const marketFor = (lot: { id: string; uf?: string; title?: string }): LotMarket | undefined => {
    const key = `${lot.id}|${lot.uf ?? ""}`;
    if (marketCache.has(key)) return marketCache.get(key);
    const m = withConditionAnchor(
      marketById.get(lot.id),
      conditionFor(lot).media,
      lot.uf,
      aiPanelQuery.data,
    );
    marketCache.set(key, m);
    return m;
  };
  // Lotes já excluídos (ver src/lib/lot-exclusion.server.ts) — alimenta o badge "possível
  // lixo" na listagem. Calculado no CLIENTE (não persistido): volume baixo, sem gasto de IA.
  const excludedLotsQuery = useExcludedLotsQuery();
  // Termos que o usuário já negou ("isto não é lixo" — clique no badge, ver
  // `onDismissTrash`/`dismissPossibleTrash`). Filtrados de AMBOS os lados do casamento por
  // palavras-chave, então o aprendizado vale globalmente, não só pro lote clicado.
  const trashDenylistQuery = useTrashDenylistQuery();
  const notVinylQuery = useNotVinylMarksQuery();
  // "Possível lixo": ver `possibleTrashMap` em `lot-exclusion.ts` (também usada pela Análise).
  const possibleTrashById = useMemo(
    () =>
      possibleTrashWithVinylCheck(
        lots.data?.lots ?? [],
        (id) => {
          const album = albumById.get(id) ?? null;
          return [parseAiAlbum(album).artist, album, marketById.get(id)?.releaseTitle];
        },
        excludedLotsQuery.data ?? [],
        new Set(trashDenylistQuery.data ?? []),
        notVinylQuery.data ?? [],
      ),
    [
      excludedLotsQuery.data,
      trashDenylistQuery.data,
      notVinylQuery.data,
      lots.data,
      albumById,
      marketById,
    ],
  );
  const possibleTrashFor = (lot: { id: string }) => possibleTrashById.get(lot.id) ?? null;
  const dismissTrashMutation = useMutation({
    mutationFn: async (terms: string[]) => await runDismissTrash({ data: { terms } }),
    onMutate: (terms) => {
      // Otimista: o badge some NA HORA (o memo acima recalcula assim que o cache muda).
      const prev = trashDenylistQuery.data ?? [];
      queryClient.setQueryData(["trash-keyword-denylist"], [...new Set([...prev, ...terms])]);
      return { prev };
    },
    onError: (error: unknown, _terms, ctx) => {
      if (ctx) queryClient.setQueryData(["trash-keyword-denylist"], ctx.prev);
      toast.error((error as Error)?.message || "Não foi possível salvar");
    },
    onSuccess: () => toast.success('Marcado como "não é lixo" — o sistema aprendeu'),
  });
  // Demanda (visualizações/lances) por lote, do mesmo cache `lot_condition`.
  const demandById = useMemo(() => demandMap(lotConditionQuery.data), [lotConditionQuery.data]);
  // Nº de lances AO VIVO (peca.asp) dos vigiados/lances/agendados tem prioridade sobre o do
  // catálogo (relido a cada ~30 min no servidor).
  const demandFor = (lot: { id?: string }) => {
    if (!lot.id) return null;
    const base = demandById.get(lot.id);
    const live = lotDetailsData[lot.id];
    if (live?.bids === undefined) return base ?? null;
    return {
      views: base?.views ?? null,
      bids: live.bids,
      at: live.at ? new Date(live.at).toISOString() : (base?.at ?? null),
    };
  };

  // Coleção do usuário: discos que ele JÁ possui (`collection_items`). Usada só para marcar
  // no card, com um ícone roxo, os lotes que ele já tem — evitando arrematar duplicado. Mesma
  // query key da página Coleção → compartilha o cache (1 GET leve, base pequena, single-user).
  const collectionQuery = useCollectionQuery();
  // Relações manuais (override por lote) e aprendizado (feedback por assinatura). Mesmas
  // chaves de app_state; compartilham cache entre telas.
  // Best-effort: um erro aqui NUNCA pode derrubar a home (a relação/aprendizado é acessório).
  const collectionLinksQuery = useCollectionLinksQuery();
  const collectionFeedbackQuery = useCollectionFeedbackQuery();
  // Termos negados como genéricos demais para casar a Coleção (clique no painel de relação
  // quando o casamento foi falso positivo por causa de uma palavra específica — ver
  // `matchedAlbumTerms`/`ownedScore` em `wantlist-match.ts`). Mesmo padrão do
  // "possível lixo": filtrado dos dois lados, só cresce, vale globalmente.
  const collectionKeywordDenylistQuery = useCollectionKeywordDenylistQuery();
  const collectionKeywordDenylist = useMemo(
    () => new Set(collectionKeywordDenylistQuery.data ?? []),
    [collectionKeywordDenylistQuery.data],
  );
  // Apelidos de artista curados no Analytics (fusão manual de grafias) — mesma chave/cache da
  // tela de Analytics (`queryKeys.analyticsAliases`). Reusados aqui pra uma correção de grafia feita
  // lá também valer no casamento da Coleção, sem precisar corrigir duas vezes.
  const analyticsAliasesQuery = useAnalyticsAliasesQuery();
  const artistAliases = useMemo(
    () => analyticsAliasesQuery.data?.artists ?? {},
    [analyticsAliasesQuery.data],
  );
  const collById = useMemo(() => {
    const map = new Map<string, CollectionItem>();
    for (const it of collectionQuery.data ?? []) map.set(it.id, it);
    return map;
  }, [collectionQuery.data]);
  const collLabel = (itemId: string): string => {
    const it = collById.get(itemId);
    return it ? [it.artist, it.album].filter(Boolean).join(" ") : "";
  };
  // Candidatos de casamento a partir da coleção (`ownedCandidate` separa tokens de artista e
  // álbum para dosar a confiança). Ignora buckets ruidosos (Lote/Coletâneas/Não classificados)
  // e artista vazio, que gerariam tokens fracos e falsos positivos.
  const ownedCands = useMemo(
    () => buildOwnedCandidates(collectionQuery.data ?? [], artistAliases),
    [collectionQuery.data, artistAliases],
  );
  // `lot_id` das peças EXATAS já arrematadas → id do item da coleção (casamento 100% preciso).
  const ownedByLotId = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of collectionQuery.data ?? []) if (it.lotId) map.set(it.lotId, it.id);
    return map;
  }, [collectionQuery.data]);
  // Identidade de cada lote (título + artista efetivo + álbum IA + release Discogs), reusada
  // pelo casamento automático, pelo aprendizado e pela assinatura das decisões.
  const identityById = useMemo(
    () =>
      lotIdentityMap(
        lots.data?.lots ?? [],
        albumById,
        marketById,
        artistAliases,
        lotEditionsQuery.data,
      ),
    [lots.data, albumById, marketById, artistAliases, lotEditionsQuery.data],
  );
  // Casamento AUTOMÁTICO cru (antes de override/aprendizado): peça exata (score 1) ou ≥50%.
  const ownedAutoById = useMemo(
    () =>
      ownedAutoMap({
        lots: lots.data?.lots ?? [],
        ownedByLotId,
        ownedCands,
        identityById,
        denylist: collectionKeywordDenylist,
        labelOf: collLabel,
      }),
    // collLabel depende de collById (memo estável); ownedByLotId/identityById cobrem os dados.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ownedCands, ownedByLotId, identityById, collById, collectionKeywordDenylist],
  );

  // "Atualizar relações": rebusca Coleção, vínculos, rejeições ("não tenho") e termos negados —
  // a Coleção fica em cache por 1h, então discos recém-adicionados (aqui ou em outro aparelho)
  // não casavam com os lotes até expirar. O casamento é recalculado para TODOS os lotes e
  // `resolveOwned` continua respeitando as decisões do usuário (rejeitado/vinculado não muda).
  const [refreshingCollection, setRefreshingCollection] = useState(false);
  const refreshCollectionMatches = async () => {
    setRefreshingCollection(true);
    try {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: queryKeys.collection }),
        queryClient.refetchQueries({ queryKey: queryKeys.collectionLinks }),
        queryClient.refetchQueries({ queryKey: queryKeys.collectionFeedback }),
        queryClient.refetchQueries({ queryKey: ["collection-keyword-denylist"] }),
      ]);
    } finally {
      setRefreshingCollection(false);
    }
  };

  const EMPTY_IDENTITY: LotIdentity = useMemo(
    () => ({ text: "", tokens: new Set<string>(), years: new Set<number>() }),
    [],
  );
  const links: CollectionLinks = collectionLinksQuery.data ?? {};
  const feedback: OwnedFeedback[] = collectionFeedbackQuery.data ?? [];
  // Resolução tolerante: qualquer erro no casamento/aprendizado vira "sem relação" (cinza),
  // nunca uma exceção que derrube a home.
  const ownedResolutionFor = (lot: { id: string }): OwnedResolution => {
    try {
      return resolveOwned(
        lot.id,
        links,
        ownedAutoById.get(lot.id) ?? null,
        feedback,
        identityById.get(lot.id) ?? EMPTY_IDENTITY,
        (itemId) => ownedCands.find((c) => c.id === itemId),
      );
    } catch {
      return { kind: "none" };
    }
  };
  // `OwnedHit` efetivo para o ícone do card (cinza quando null).
  const ownedFor = (lot: { id: string }): OwnedHit | null => {
    return ownedHitFromResolution(ownedResolutionFor(lot), collLabel);
  };

  // Painel de relação (abre ao tocar o ícone) + assinatura da decisão + gravação. O lote é
  // um formato mínimo (id/título/artista) — serve tanto para VinylLot quanto para os lances.
  type PanelLot = { id: string; title: string; artist?: string };
  const [ownedPanelLot, setOwnedPanelLot] = useState<PanelLot | null>(null);
  const sigForLot = (lot: PanelLot) => {
    const ai = parseAiAlbum(albumById.get(lot.id) ?? null);
    const market = marketById.get(lot.id);
    return ownedSignatureFromLot({
      artist: ai.artist ?? lot.artist ?? null,
      album: ai.album ?? null,
      title: lot.title,
      year: ai.year ?? market?.year ?? null,
    });
  };
  const applyDecision = (lot: PanelLot, value: string | false | null, itemId: string | null) => {
    const sig = sigForLot(lot);
    const prevLinks = collectionLinksQuery.data ?? {};
    const prevFeedback = collectionFeedbackQuery.data ?? [];
    // Otimista: reflete na hora nas duas caches.
    queryClient.setQueryData<CollectionLinks>(queryKeys.collectionLinks, (old) => {
      const next = { ...(old ?? {}) };
      if (value === null) delete next[lot.id];
      else next[lot.id] = value;
      return next;
    });
    queryClient.setQueryData<OwnedFeedback[]>(queryKeys.collectionFeedback, (old) => {
      const kept = (old ?? []).filter((e) => e.lotId !== lot.id);
      if (value === null || !itemId) return kept;
      return [
        ...kept,
        {
          lotId: lot.id,
          itemId,
          verdict: value === false ? "neg" : "pos",
          artist: sig.artist,
          album: sig.album,
          year: sig.year,
        },
      ];
    });
    void runApplyDecision({ data: { lotId: lot.id, value, itemId, sig } })
      .catch((error: unknown) => {
        queryClient.setQueryData(queryKeys.collectionLinks, prevLinks);
        queryClient.setQueryData(queryKeys.collectionFeedback, prevFeedback);
        toast.error((error as Error)?.message || "Não foi possível salvar a relação");
      })
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.collectionLinks });
        void queryClient.invalidateQueries({ queryKey: queryKeys.collectionFeedback });
      });
  };

  // --- "Ficar de olho" -------------------------------------------------------------------
  // Marca um lote como compra muito em vista; quando OUTRO lote casa (artista+álbum, mesmo
  // motor da Coleção) com um disco marcado, o card ganha borda/selo próprios. Best-effort: um
  // erro aqui nunca derruba a home (queries com fallback vazio, casamento em try/catch).
  const lookoutQuery = useLookoutQuery();
  const lookoutLinksQuery = useLookoutLinksQuery();
  const lookoutCands = useMemo(
    () => lookoutCandidates(lookoutQuery.data ?? [], artistAliases),
    [lookoutQuery.data, artistAliases],
  );
  // Itens ATIVOS por lote de origem (o lote marcado) e por id (para o teto do selo).
  const lookoutByOrigin = useMemo(() => {
    const map = new Map<string, (typeof lookoutCands)[number]["item"]>();
    for (const it of lookoutQuery.data ?? []) {
      if (it.status !== "active") continue;
      map.set(it.lotId, it);
      // Álbuns juntados também têm o lote de origem marcado.
      for (const m of it.merged ?? []) map.set(m.lotId, it);
    }
    return map;
  }, [lookoutQuery.data]);
  const lookoutItemById = useMemo(
    () => new Map((lookoutQuery.data ?? []).map((it) => [it.id, it])),
    [lookoutQuery.data],
  );
  type LookoutLot = {
    id: string;
    title: string;
    artist?: string;
    image: string | null;
    house: string;
    url: string;
    dayKey?: string;
  };
  const lookoutFor = (lot: { id: string }) => {
    const origin = lookoutByOrigin.get(lot.id) ?? null;
    let hit: LookoutHit | null = null;
    try {
      const identity = identityById.get(lot.id);
      if (identity && lookoutCands.length) {
        hit = matchLookoutForLot(lookoutCands, lot.id, identity, lookoutLinksQuery.data);
      }
    } catch {
      /* falha de casamento de um lote é ignorada */
    }
    const maxPrice = hit
      ? (lookoutItemById.get(hit.itemId)?.maxPrice ?? null)
      : (origin?.maxPrice ?? null);
    // Binóculos marcado: o lote de origem OU qualquer lote que casa com confiança com um disco
    // de olho (o mesmo critério do selo "De olho · NN%").
    const sureHit = Boolean(hit && (hit.confirmed || hit.score >= LOOKOUT_CONFIDENT_MIN));
    return { on: Boolean(origin) || sureHit, hit, maxPrice };
  };
  // Dados do lote para criar/inserir no "de olho" (artista efetivo, álbum e ano já identificados).
  const lookoutDraft = (lot: LookoutLot) => {
    const ai = parseAiAlbum(albumById.get(lot.id) ?? null);
    const market = marketById.get(lot.id);
    return {
      lotId: lot.id,
      artist: effectiveArtist({ id: lot.id, artist: lot.artist ?? "", title: lot.title }),
      album: ai.album ?? "",
      year: ai.year ?? market?.year ?? null,
      title: lot.title,
      house: lot.house,
      image: lot.image,
      url: lot.url,
      dayKey: lot.dayKey ?? "",
    };
  };
  // Pergunta "criar novo ou inserir no existente?" — só quando há dúvida (disco parecido).
  const [lookoutAsk, setLookoutAsk] = useState<{
    lot: LookoutLot;
    candidates: LookoutItem[];
  } | null>(null);
  const attachLookoutMutation = useMutation({
    mutationFn: async (vars: { itemId: string; lot: LookoutLot }) =>
      await runAttachLookout({ data: { itemId: vars.itemId, ...lookoutDraft(vars.lot) } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.lookout });
      void queryClient.invalidateQueries({ queryKey: queryKeys.lookoutOverview });
      toast.success("Inserido no disco que já estava de olho");
    },
    onError: (error: unknown) =>
      toast.error((error as Error)?.message || "Não foi possível inserir no disco existente"),
  });
  const toggleLookoutMutation = useMutation({
    mutationFn: async (lot: LookoutLot) => {
      const origin = lookoutByOrigin.get(lot.id) ?? null;
      const lotHit = lookoutFor(lot).hit;
      if (!origin && lotHit && (lotHit.confirmed || lotHit.score >= LOOKOUT_CONFIDENT_MIN)) {
        // Lote que só CASA com um disco de olho (binóculos marcado pelo casamento): desmarcar =
        // "não é este disco" — o disco continua de olho para os demais lotes.
        resolveLookout(lot.id, "dismiss", lotHit);
        return { added: false, item: null, artist: "", dismissed: true as const };
      }
      const draft = lookoutDraft(lot);
      const artist = draft.artist;
      const res = await runToggleLookout({
        data: { ...draft, on: !origin, itemId: origin?.id },
      });
      return { added: !origin, item: res.item, artist, dismissed: false as const };
    },
    onSuccess: ({ added, item, artist, dismissed }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.lookout });
      void queryClient.invalidateQueries({ queryKey: queryKeys.lookoutOverview });
      if (dismissed) {
        toast.success("Lote desvinculado do disco de olho (não é este disco)");
      } else if (!added) {
        toast.success("Deixou de ficar de olho");
      } else if (!item?.album || !artist || artist === LOTE_LABEL) {
        toast.warning(
          "De olho marcado, mas o artista/álbum não foi identificado — complete na página De olho para o destaque funcionar",
        );
      } else {
        toast.success("De olho: vou destacar este disco quando reaparecer");
      }
    },
    onError: (error: unknown) =>
      toast.error((error as Error)?.message || "Não foi possível ficar de olho"),
  });
  // Confirmar ("é este disco") ou descartar ("não é") UM lote — otimista, com rollback.
  const resolveLookout = (lotId: string, decision: "confirm" | "dismiss", hit: LookoutHit) => {
    const value: string | false = decision === "confirm" ? hit.itemId : false;
    const prev = lookoutLinksQuery.data ?? {};
    queryClient.setQueryData<LookoutLinks>(queryKeys.lookoutLinks, (old) => ({
      ...(old ?? {}),
      [lotId]: value,
    }));
    void runSetLookoutLink({ data: { lotId, value } })
      .catch((error: unknown) => {
        queryClient.setQueryData(queryKeys.lookoutLinks, prev);
        toast.error((error as Error)?.message || "Não foi possível salvar a decisão");
      })
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.lookoutLinks });
        void queryClient.invalidateQueries({ queryKey: queryKeys.lookoutOverview });
      });
  };
  const answerLookoutAsk = (choice: "new" | string) => {
    const ask = lookoutAsk;
    setLookoutAsk(null);
    if (!ask) return;
    if (choice === "new") toggleLookoutMutation.mutate(ask.lot);
    else attachLookoutMutation.mutate({ itemId: choice, lot: ask.lot });
  };
  /** Props do `LotCard` para o "ficar de olho" (espalhar no card: `{...lookoutProps(lot)}`). */
  const lookoutProps = (lot: LookoutLot) => {
    const lookout = lookoutFor(lot);
    return {
      lookout,
      onToggleLookout: () => {
        // Marcando um disco novo: se há item parecido, pergunta antes de criar.
        if (!lookoutFor(lot).on) {
          const d = lookoutDraft(lot);
          // Reedição moderna (palavras do título/sobrescrita) e master do Discogs também decidem
          // se é o MESMO disco de um item existente.
          const lotEdition = resolveLotEdition(lot.title, lotEditionsQuery.data?.[lot.id]);
          const candidates = similarLookoutItems(lookoutQuery.data ?? [], {
            ...d,
            edition: lotEdition === "modern" ? "modern" : null,
            masterId: marketById.get(lot.id)?.masterId ?? null,
          });
          if (candidates.length) {
            setLookoutAsk({ lot, candidates });
            return;
          }
        }
        toggleLookoutMutation.mutate(lot);
      },
      onResolveLookout: (decision: "confirm" | "dismiss") => {
        if (lookout.hit) resolveLookout(lot.id, decision, lookout.hit);
      },
    };
  };

  // "Este termo não deveria contar" (painel de relação, casamento com falso positivo) — mesmo
  // padrão otimista do `dismissTrashMutation`: o termo some do cálculo do score na hora.
  const dismissCollectionMatchMutation = useMutation({
    mutationFn: async (terms: string[]) => await runDismissCollectionMatch({ data: { terms } }),
    onMutate: (terms) => {
      const prev = collectionKeywordDenylistQuery.data ?? [];
      queryClient.setQueryData(["collection-keyword-denylist"], [...new Set([...prev, ...terms])]);
      return { prev };
    },
    onError: (error: unknown, _terms, ctx) => {
      if (ctx) queryClient.setQueryData(["collection-keyword-denylist"], ctx.prev);
      toast.error((error as Error)?.message || "Não foi possível salvar");
    },
    onSuccess: () => toast.success("Termo marcado como genérico — o casamento vai melhorar"),
  });

  // Exclusão definitiva de lote (DELETE físico + aprendizado — ver
  // src/lib/lot-exclusion.server.ts). Um diálogo só, controlado por este estado.
  const [excludeTarget, setExcludeTarget] = useState<{ id: string; title: string } | null>(null);
  const excludeMutation = useMutation({
    mutationFn: async (input: { lotId: string; reason?: string }) =>
      await runExcludeLot({ data: input }),
    onSuccess: (result, input) => {
      if (!result.ok) {
        toast.error("Este lote já não estava mais na listagem");
        return;
      }
      patchLotsCaches(queryClient, (list) => list.filter((item) => item.id !== input.lotId));
      void queryClient.invalidateQueries({ queryKey: ["excluded-lots"] });
      toast.success("Lote excluído — não volta a aparecer");
      setExcludeTarget(null);
    },
    onError: (error: unknown) => {
      toast.error((error as Error)?.message || "Não foi possível excluir o lote");
    },
  });

  // Casas verificadas: fonte da verdade é o servidor (app_state). O localStorage é só
  // um cache para pintar a tela na hora, sem esperar a rede.
  const LS_VERIFIED = "garimpo:verifiedHouses";
  useEffect(() => {
    try {
      const raw = localStorage.getItem(LS_VERIFIED);
      if (raw) setVerifiedSet(new Set<string>(JSON.parse(raw)));
    } catch {
      /* localStorage indisponível: segue sem cache */
    }
  }, []);
  const verifiedQuery = useQuery({
    queryKey: ["verified-houses"] as const,
    queryFn: () => fetchVerified(),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const migratedVerified = useRef(false);
  useEffect(() => {
    if (!verifiedQuery.data || migratedVerified.current) return;
    migratedVerified.current = true;
    const server = new Set<string>(verifiedQuery.data);
    // Migração única: se o localStorage tinha marcações que o servidor ainda não
    // conhece (estado pré-persistência), envia para o servidor para não perdê-las.
    let local: string[] = [];
    try {
      local = JSON.parse(localStorage.getItem(LS_VERIFIED) ?? "[]");
    } catch {
      local = [];
    }
    const merged = new Set<string>([...server, ...local]);
    setVerifiedSet(merged);
    try {
      localStorage.setItem(LS_VERIFIED, JSON.stringify([...merged]));
    } catch {
      /* ignore */
    }
    if (merged.size > server.size) {
      void saveVerified({ data: { keys: [...merged] } }).catch(() => {
        /* best-effort: a marcação continua no cache local */
      });
    }
  }, [verifiedQuery.data, saveVerified]);
  const toggleVerified = (key: string) => {
    setVerifiedSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else {
        next.add(key);
        // Ao MARCAR como verificada, fecha a casa (não faz sentido deixá-la expandida
        // depois de conferida; ela também migra para a seção "Já verificadas").
        setOpenHouses((open) => {
          if (!open.has(key)) return open;
          const n = new Set(open);
          n.delete(key);
          return n;
        });
      }
      const list = [...next];
      try {
        localStorage.setItem(LS_VERIFIED, JSON.stringify(list));
      } catch {
        /* localStorage indisponível: segue sem cache */
      }
      // Persiste no servidor; em falha, reverte o estado local e avisa.
      void saveVerified({ data: { keys: list } })
        .then(() => queryClient.setQueryData(["verified-houses"], list))
        .catch((error: unknown) => {
          setVerifiedSet(prev);
          try {
            localStorage.setItem(LS_VERIFIED, JSON.stringify([...prev]));
          } catch {
            /* ignore */
          }
          toast.error((error as Error)?.message || "Não foi possível salvar a casa verificada");
        });
      return next;
    });
  };

  const [pending, setPending] = useState<string | null>(null);
  const [refreshingDay, setRefreshingDay] = useState<string | null>(null);

  const refreshDay = (day: string) => {
    void (async () => {
      setRefreshingDay(day);
      try {
        const fresh = await fetchLots({ data: { force: true, day } });
        queryClient.setQueryData(queryKeys.lots, fresh);
        toast.success("Dia atualizado");
      } catch (error) {
        toast.error((error as Error)?.message || "Não foi possível atualizar este dia agora");
      } finally {
        setRefreshingDay(null);
        void queryClient.invalidateQueries({ queryKey: queryKeys.watched });
      }
    })();
  };

  // Força a atualização de Vigiados/Lances (conta LeilõesBR) fora do TTL de 5min — inclui o
  // status "Vendido" (`lot_sales` + peca.asp), que depende desses dados. Não refaz a varredura
  // geral (`refreshDay` já cobre isso): só a conta + os detalhes por lote (peca.asp) que casam
  // com ela.
  const [refreshingWatched, setRefreshingWatched] = useState(false);
  const [refreshingBids, setRefreshingBids] = useState(false);

  // `queryClient.invalidateQueries` resolve quando o refetch TERMINA (sucesso OU erro), não
  // quando dá certo — então usamos `refetch()` da própria query (expõe o erro de verdade) em
  // vez de `invalidateQueries` para os vigiados/lances, cujo sucesso o toast precisa refletir.
  // As duas queries de status "Vendido" (`lot-details`/`sold-lots`) já são leves e escopadas
  // (peca.asp por lote + leitura de `lot_sales`, nunca o catálogo inteiro) — o botão só força
  // essas duas a refazer a busca agora, o mesmo que `refetchOnMount: "always"` já faz sozinho
  // ao abrir a tela.
  const refreshWatched = () => {
    void (async () => {
      setRefreshingWatched(true);
      try {
        const result = await refetchWatchedFresh();
        if (result.error) throw result.error;
        toast.success("Vigiados atualizados");
      } catch (error) {
        toast.error((error as Error)?.message || "Não foi possível atualizar os vigiados agora");
      } finally {
        setRefreshingWatched(false);
        void queryClient.invalidateQueries({ queryKey: ["lot-details"] });
        void queryClient.invalidateQueries({ queryKey: ["sold-lots"] });
      }
    })();
  };

  const refreshBids = () => {
    void (async () => {
      setRefreshingBids(true);
      try {
        const result = await refetchBidsFresh();
        if (result.error) throw result.error;
        toast.success("Lances atualizados");
      } catch (error) {
        toast.error((error as Error)?.message || "Não foi possível atualizar os lances agora");
      } finally {
        setRefreshingBids(false);
        void queryClient.invalidateQueries({ queryKey: ["lot-details"] });
        void queryClient.invalidateQueries({ queryKey: ["sold-lots"] });
      }
    })();
  };

  // Vigiados + lances de uma vez (botão "Atualizar" da aba Vigiados e o auto-refresh de 1 min
  // enquanto ela está aberta). `silent` = disparo automático: sem toast (nem de erro), para não
  // poluir a tela a cada minuto. Ignora a chamada se a anterior ainda não terminou.
  const [refreshingWatchedAndBids, setRefreshingWatchedAndBids] = useState(false);
  const refreshingWatchedAndBidsRef = useRef(false);
  const refreshWatchedAndBids = (silent = false) => {
    if (refreshingWatchedAndBidsRef.current) return;
    refreshingWatchedAndBidsRef.current = true;
    void (async () => {
      setRefreshingWatchedAndBids(true);
      try {
        // Manual: lê a conta de novo (pula o cache de 60s do servidor). Automático: aceita o cache.
        const results = await Promise.all(
          silent
            ? [watched.refetch({ throwOnError: true }), bids.refetch({ throwOnError: true })]
            : [refetchWatchedFresh(), refetchBidsFresh()],
        );
        for (const r of results) if (r.error) throw r.error;
        if (!silent) toast.success("Vigiados e lances atualizados");
      } catch (error) {
        if (!silent) {
          toast.error((error as Error)?.message || "Não foi possível atualizar agora");
        }
      } finally {
        refreshingWatchedAndBidsRef.current = false;
        setRefreshingWatchedAndBids(false);
        void queryClient.invalidateQueries({ queryKey: ["lot-details"] });
        void queryClient.invalidateQueries({ queryKey: ["sold-lots"] });
      }
    })();
  };

  // Auto-refresh da aba Vigiados nos minutos em que a conta NÃO é relida (v0.155.0): só o valor
  // atual/próximo lance (`peca.asp`, queries `lot-details`) e o status de vendido.
  const refreshLotDetails = () => {
    void queryClient.invalidateQueries({ queryKey: ["lot-details"] });
    void queryClient.invalidateQueries({ queryKey: ["sold-lots"] });
  };

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshPct, setRefreshPct] = useState<number | null>(null);
  // Fase atual (rótulo no botão) depois que a varredura geral (com % preciso) termina —
  // as fases seguintes têm tamanhos heterogêneos demais pra uma % confiável, então só
  // mostram o que estão fazendo (mesmo espírito das seções do `refresh.yml`).
  const [refreshPhase, setRefreshPhase] = useState<string | null>(null);
  // Atualiza tudo em BLOCOS sequenciais (uma requisição por vez), evitando uma varredura
  // completa que estoura o tempo do servidor em produção — mesma ordem do cron automático
  // (`refresh.yml`): varredura geral → descoberta por galeria → nº de lote → estado
  // Disco/Capa → identificação por IA (só dispara, não espera terminar).
  const refreshAll = () => {
    void (async () => {
      setRefreshingAll(true);
      setRefreshPct(0);
      setRefreshPhase(null);
      try {
        const SIZE = 15;
        let fromPage: number | null = null;
        let total = 0;
        for (let guard = 0; guard < 80; guard += 1) {
          const res = await runChunk({ data: { fromPage, size: SIZE } });
          if (fromPage === null) total = res.total || 0;
          fromPage = res.nextPage;
          // páginas vão da última (total) em direção ao começo da janela
          const scannedTop = total ? total - (fromPage ?? 0) : 0;
          setRefreshPct(total ? Math.min(99, Math.round((scannedTop / total) * 100)) : null);
          if (fromPage === null) break;
        }
        setRefreshPct(null);

        // Descoberta por galeria: casas fora da plataforma ou cuja categoria "Disco de
        // Vinil" não bate com a marcação da LeilõesBR (ex.: Abreu Colecionismo) — sem isso
        // essas casas nunca aparecem só pela varredura geral acima.
        setRefreshPhase("Descobrindo por galeria…");
        let galleryOffset = 0;
        for (let guard = 0; guard < 70; guard += 1) {
          const res = await runGalleryscanFn({ data: { offset: galleryOffset, count: 3 } });
          if (res.done || res.nextOffset == null) break;
          galleryOffset = res.nextOffset;
        }

        // Preenche o nº do lote (via catálogo das casas) percorrendo os leilões por cursor.
        setRefreshPhase("Preenchendo nº de lote…");
        let enrichOffset = 0;
        for (let guard = 0; guard < 60; guard += 1) {
          const res = await runEnrich({ data: { max: 6, offset: enrichOffset } });
          if (res.done || res.nextOffset == null) break;
          enrichOffset = res.nextOffset;
        }

        // Estado Disco/Capa (lê o mesmo catálogo já usado acima, sem custo extra de rede).
        setRefreshPhase("Lendo estado Disco/Capa…");
        for (let guard = 0; guard < 40; guard += 1) {
          const res = await runConditionFn({ data: { max: 8 } });
          if (res.done) break;
        }

        const fresh = await fetchLots({ data: {} });
        queryClient.setQueryData(queryKeys.lots, fresh);
        toast.success("Lista atualizada");

        // Identificação por IA (artista/álbum): UMA chamada só, nunca espera o batch
        // terminar — a Claude processa em Batches (minutos) e o resto completa sozinho no
        // próximo ciclo do cron ou no próximo "Atualizar tudo".
        setRefreshPhase("Enviando identificação por IA…");
        try {
          const identRes = await runAiidentFn();
          if ("skipped" in identRes) {
            // nenhum provedor de IA configurado — nada a informar
          } else if ("pending" in identRes) {
            toast.info("Identificação por IA: coletando o lote anterior — vai completar sozinho");
          } else if ("submitted" in identRes && (identRes.submitted ?? 0) > 0) {
            toast.info(
              `Identificação por IA enviada (${identRes.submitted} lote(s)) — vai completar sozinho`,
            );
          } else if ("sync" in identRes && !identRes.done) {
            toast.info("Identificação por IA: mais um lote processado — o resto completa sozinho");
          }
        } catch (error) {
          console.error("[refreshAll] falha ao disparar identificação por IA", error);
        }
      } catch (error) {
        toast.error((error as Error)?.message || "Não foi possível atualizar a lista agora");
      } finally {
        setRefreshingAll(false);
        setRefreshPct(null);
        setRefreshPhase(null);
        void queryClient.invalidateQueries({ queryKey: queryKeys.watched });
      }
    })();
  };

  const toggle = useMutation({
    mutationFn: async (lot: { idPeca: string; idLeilao: string; base: string; watch: boolean }) =>
      await runToggle({ data: lot }),
    onMutate: (lot) => setPending(lot.idPeca),
    onSuccess: (result, lot) => {
      patchLotsCaches(queryClient, (list) =>
        list.map((item) =>
          item.idPeca === lot.idPeca ? { ...item, watched: result.watched } : item,
        ),
      );
      // O acumulador de "vigiados vistos" (ver comentário acima de `watched`) precisa refletir
      // as DUAS direções NA HORA, sem esperar o refetch de `listWatched` (que lê a conta do
      // LeilõesBR de novo): `watchedIds` (linha ~1091) tem PRIORIDADE sobre `lot.watched` do
      // card sempre que `watchedIds.size > 0` — então vigiar um lote pela primeira vez (com
      // outros já vigiados) confirmava no site mas o card no dia continuava aparecendo "não
      // vigiado" até o próximo refetch pegar o lote novo (a conta do LeilõesBR pode demorar a
      // refletir o toggle que acabou de fazer). Desvigiar já saía na hora (delete); vigiar
      // precisa do mesmo tratamento (set), reconstruindo o `WatchedLot` a partir do lote já
      // conhecido na varredura geral (`lotsQuery`) — os únicos campos que o toggle devolve são
      // idPeca/idLeilao/base/watch.
      const key = `${lot.idLeilao}-${lot.idPeca}`;
      if (!result.watched) {
        watchedAccumRef.current!.delete(key);
      } else {
        const src = lots.data?.lots.find((item) => item.idPeca === lot.idPeca);
        // Lote fora da varredura geral (ex.: lance dado em casa/dia fora da janela): sem `src` o
        // vigiado não entrava na aba Vigiados até recarregar a página. Cai nos dados do lance.
        const bid = src ? undefined : bidsAccumRef.current!.get(key);
        if (!src && bid) {
          const [bd, bm, by] = bid.date.split("/");
          const bidDay = bd && bm && by ? `${by}-${bm}-${bd}` : "";
          const [ty, tm, td] = (todayKey ?? "").split("-");
          // `date` de vigiado é o dia do LEILÃO; a do lance pode ser anterior (seria podada na hora).
          const date = bidDay && todayKey && bidDay >= todayKey ? bid.date : `${td}/${tm}/${ty}`;
          watchedAccumRef.current!.set(key, {
            id: key,
            idPeca: lot.idPeca,
            idLeilao: lot.idLeilao,
            base: lot.base,
            lote: bid.lote,
            title: bid.title,
            url: bid.url,
            image: bid.image,
            price: "",
            date,
            time: "",
            house: bid.house,
            houseUrl: "",
            uf: bid.uf,
            artist: extractArtist(bid.title),
            watched: true,
          });
        }
        if (src) {
          const [yyyy, mm, dd] = src.dayKey.split("-");
          watchedAccumRef.current!.set(key, {
            id: key,
            idPeca: lot.idPeca,
            idLeilao: lot.idLeilao,
            base: lot.base,
            lote: src.lote,
            title: src.title,
            url: src.url,
            image: src.image,
            price: src.price,
            date: dd && mm && yyyy ? `${dd}/${mm}/${yyyy}` : "",
            time: src.time,
            house: src.house,
            houseUrl: src.houseUrl,
            uf: src.uf,
            artist: src.artist,
            watched: true,
          });
        }
      }
      saveAccum(WATCHED_ACCUM_STORAGE_KEY, watchedAccumRef.current!);
      // O card da aba Lances lê `bid.watched` (foto da página de lances), não `watchedIds`: sem
      // atualizar o acumulador/cache de lances o botão ficava em "Vigiar" até recarregar a página.
      if (bidsAccumRef.current!.has(key)) {
        const b = bidsAccumRef.current!.get(key)!;
        bidsAccumRef.current!.set(key, { ...b, watched: result.watched });
        saveAccum(BIDS_ACCUM_STORAGE_KEY, bidsAccumRef.current!);
        queryClient.setQueryData(queryKeys.bids, [...bidsAccumRef.current!.values()]);
      }
      // NÃO invalida queryKeys.watched aqui: a conta do LeilõesBR pode demorar a refletir o
      // toggle que acabou de ser confirmado (ver `toggleWatchOnSite`), e um refetch imediato
      // trazia a lista "atrasada" (sem o lote recém-vigiado, ou ainda com o recém-desvigiado) —
      // o `mergeWatchedAccum` então desfazia a atualização otimista acima (apagava o vigiado
      // novo por "sumiu do fresh e o leilão não terminou", ou reinseria o desvigiado por ainda
      // vir no fresh), fazendo o card voltar ao estado errado mesmo com o LeilõesBR já
      // confirmado. O estado que acabamos de gravar já é autoritativo (veio da resposta do
      // próprio endpoint de toggle); o próximo refetch natural (`staleTime`, refresh manual etc.)
      // reconcilia quando a conta do LeilõesBR já tiver atualizado.
      queryClient.setQueryData(queryKeys.watched, [...watchedAccumRef.current!.values()]);
      if (result.watched) toast.success("Lote vigiado no LeilõesBR");
      else
        toast.success("Vigia removida no LeilõesBR", {
          duration: 5000,
          action: { label: "Desfazer", onClick: () => toggle.mutate({ ...lot, watch: true }) },
        });
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível sincronizar a vigia"),
    onSettled: () => setPending(null),
  });

  // Edição manual de tags da IA (add/remove ao passar o mouse): atualiza o cache queryKeys.lotAi
  // otimisticamente e persiste no banco.
  const patchTags = (id: string, tags: string[]) =>
    queryClient.setQueriesData({ queryKey: queryKeys.lotAi }, (old: unknown) =>
      Array.isArray(old)
        ? old.map((r) => (r && (r as { id: string }).id === id ? { ...r, tags } : r))
        : old,
    );
  const saveTagsMut = useMutation({
    mutationFn: (v: { id: string; tags: string[] }) => runSaveTags({ data: v }),
    onMutate: (v: { id: string; tags: string[] }) => patchTags(v.id, v.tags),
    onSuccess: (res: { id: string; tags: string[] }) => {
      patchTags(res.id, res.tags);
      toast.success("Tags atualizadas");
    },
    onError: (error: Error) => {
      toast.error(error.message || "Não foi possível salvar as tags");
      void queryClient.invalidateQueries({ queryKey: queryKeys.lotAi });
    },
  });
  const editTags = (id: string) => (tags: string[]) => saveTagsMut.mutate({ id, tags });

  const days = lots.data?.days ?? [];
  // (`days` acima = janela padrão hoje..+4; `barDays` = os 25 dias da barra, com histórico.)
  const searchNorm = normalizeForMatch(search);
  // Relevância da busca: identidade (álbum da IA + artista + título) tem prioridade;
  // casa e nº do lote entram só como campos fracos, para não trazer lotes "muito
  // diferentes" quando o termo casa apenas no nome da casa.
  const searchScore = (lot: VinylLot) =>
    searchRelevance(
      `${albumFor(lot) ?? ""} ${lot.artist} ${lot.title}`,
      `${lot.house} ${lot.lote}`,
      searchNorm,
    );
  const matchesSearch = (lot: VinylLot) => searchScore(lot) > 0;
  const watchedIds = useMemo(
    () => new Set((watched.data ?? []).map((item) => item.idPeca)),
    [watched.data],
  );
  // Status do meu lance por peça (para colorir: verde = ganhando, vermelho = coberto).
  const bidStatusById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bids.data ?? []) map.set(b.idPeca, b.status);
    return map;
  }, [bids.data]);
  // Por casa: tem algum lote com lance vencendo (estrela verde) e/ou coberto (vermelha) —
  // mostradas ao lado do nome da casa nos cards de Vigiados.
  const houseBidFlags = useMemo(() => {
    const map = new Map<string, { winning: boolean; covered: boolean }>();
    for (const b of bids.data ?? []) {
      const cur = map.get(b.house) ?? { winning: false, covered: false };
      if (bidIsWinning(b.status)) cur.winning = true;
      if (bidIsCovered(b.status)) cur.covered = true;
      map.set(b.house, cur);
    }
    return map;
  }, [bids.data]);
  // Nº do lote não vem na listagem geral; preenchemos com o que já lemos das
  // páginas de vigias (l=8) e meus lances (l=4), casando por idPeca.
  const loteById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of watched.data ?? []) if (w.lote) map.set(w.idPeca, w.lote);
    for (const b of bids.data ?? []) if (b.lote) map.set(b.idPeca, b.lote);
    return map;
  }, [watched.data, bids.data]);
  // Valor ATUAL por lote (id `${idLeilao}-${idPeca}`). Não vem na página "Meus lances"
  // nem "Vigiados" — casamos pela varredura geral para exibir o valor atual nesses cards.
  const priceById = useMemo(() => {
    const map = new Map<string, string>();
    for (const lot of lots.data?.lots ?? []) if (lot.price) map.set(lot.id, lot.price);
    return map;
  }, [lots.data]);
  // Dia do LEILÃO de cada lote (id `${idLeilao}-${idPeca}`), pela varredura geral. A página
  // "Meus lances" mostra a data do lance (quando lancei), não a data em que o lote vai a
  // pregão — então os lances/vigiados do dia devem ser agrupados por ESTE dia (o do leilão),
  // não por `bid.date`. Fallback: a data do próprio card quando o lote não está na varredura.
  const dayKeyByLotId = useMemo(() => {
    const map = new Map<string, string>();
    for (const lot of lots.data?.lots ?? []) if (lot.dayKey) map.set(lot.id, lot.dayKey);
    return map;
  }, [lots.data]);
  const timeByLotId = useMemo(() => {
    const map = new Map<string, string>();
    for (const lot of lots.data?.lots ?? []) if (lot.time) map.set(lot.id, lot.time);
    return map;
  }, [lots.data]);
  const bidDayKey = (bid: { id: string; date: string }) =>
    dayKeyByLotId.get(bid.id) || watchedDateToKey(bid.date) || bid.date || "";
  // Horário do leilão por `${dia}|casa` — "Meus lances" não traz o horário (só a data do
  // lance), então casamos pelo dia+casa com a varredura geral e os vigiados, pra ordenar os
  // lances por horário do leilão igual às outras telas.
  // Casa com mais de um pregão no dia tem um horário por pregão: a chave `dia|casa|idLeilao` é
  // a exata; `dia|casa` (qualquer um dos pregões) é só o plano B quando o lance não traz o pregão.
  const houseTimeByDayHouse = useMemo(() => {
    const map = new Map<string, string>();
    for (const lot of lots.data?.lots ?? [])
      if (lot.dayKey && lot.house && lot.time) {
        map.set(`${lot.dayKey}|${lot.house}`, lot.time);
        if (lot.idLeilao) map.set(`${lot.dayKey}|${lot.house}|${lot.idLeilao}`, lot.time);
      }
    for (const w of watched.data ?? []) {
      const dayKey = watchedDateToKey(w.date);
      if (!w.house || !w.time) continue;
      if (!map.has(`${dayKey}|${w.house}`)) map.set(`${dayKey}|${w.house}`, w.time);
      const exact = `${dayKey}|${w.house}|${w.idLeilao}`;
      if (w.idLeilao && !map.has(exact)) map.set(exact, w.time);
    }
    return map;
  }, [lots.data, watched.data]);
  const houseTimeFor = (dayKey: string, house: string, idLeilao: string) =>
    houseTimeByDayHouse.get(`${dayKey}|${house}|${idLeilao}`) ??
    houseTimeByDayHouse.get(`${dayKey}|${house}`) ??
    "";
  // Lista das telas de Vigiados (aba, "Vigiados do dia", contadores): vigiados + lotes com lance que
  // não estão na vigia (`withBidsAsWatched`). `watchedIds` e o botão Vigiar seguem só com a vigia real.
  const watchedList = useMemo(
    () =>
      todayKey
        ? withBidsAsWatched(watched.data ?? [], bids.data ?? [], todayKey, {
            dayKeyOf: bidDayKey,
            timeOf: houseTimeFor,
            artistOf: extractArtist,
          })
        : (watched.data ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `bidDayKey` deriva de `dayKeyByLotId`
    [watched.data, bids.data, todayKey, dayKeyByLotId, houseTimeByDayHouse],
  );
  // "Dias Futuros": vigiados + lances de leilões DEPOIS do último dia da barra (hoje+14), que
  // não têm botão de dia próprio (respeita a busca principal).
  const lastBarDay = barDays[barDays.length - 1];
  const futureCount =
    watchedList.filter(
      (w) =>
        isFutureDay(watchedDateToKey(w.date), lastBarDay) &&
        watchedMatchesSearch(w, searchNorm, albumFor(w)),
    ).length +
    (bids.data ?? []).filter(
      (b) => isFutureDay(bidDayKey(b), lastBarDay) && bidMatchesSearch(b, searchNorm, albumFor(b)),
    ).length;
  // Meu lance por peça — para exibir "Meu lance" e corrigir o "Atual" (quando venço, o
  // valor atual É o meu lance) também nas abas de dia/vigiados, não só em "Meus lances".
  const myBidById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bids.data ?? []) if (b.myBid) map.set(b.idPeca, b.myBid);
    return map;
  }, [bids.data]);
  // Próximo lance (NOVO_VALOR) e resultado da venda (fallback rápido de "vendido" para quem
  // só VIGIA, sem lance) lidos do peca.asp — só para VIGIADOS + LANCES (conjunto pequeno; 1
  // requisição por lote). Alvos = id (`${idLeilao}-${idPeca}`) + idPeca + url para montar a
  // URL da peça no servidor. Dedup/chave por `id`, NUNCA por `idPeca` sozinho: `idPeca` só é
  // único DENTRO de uma casa (cada casa parceira é uma instalação independente da mesma
  // plataforma, com sua própria contagem) — indexar por `idPeca` já misturou o resultado de
  // venda de um lote vigiado de uma casa com outro lote (de outra casa/leilão) que só
  // coincidia no número.
  //
  // Ordem = prioridade (os pregões de HOJE/próximos primeiro, depois os passados do mais
  // recente pro mais antigo) e busca FATIADA em blocos de `LOT_DETAILS_CHUNK`: o servidor tem
  // teto de 100 alvos por chamada e os vigiados ACUMULAM (`watched-accum`, incluem dias já
  // passados) — com ~180 vigiados + lances, o teto cortava lotes arbitrários (inclusive de
  // hoje) e o card ficava sem "Próximo". Cada bloco é uma query própria (renderiza assim que
  // chega; o primeiro traz justamente os pregões mais próximos).
  const lotDetailTargets = useMemo(() => {
    const today = localTodayKey();
    const byId = new Map<string, { id: string; idPeca: string; url: string; day: string }>();
    for (const w of watched.data ?? [])
      if (w.id && w.idPeca && w.url)
        byId.set(w.id, {
          id: w.id,
          idPeca: w.idPeca,
          url: w.url,
          day: dayKeyByLotId.get(w.id) || watchedDateToKey(w.date),
        });
    for (const b of bids.data ?? [])
      if (b.id && b.idPeca && b.url && !byId.has(b.id))
        byId.set(b.id, {
          id: b.id,
          idPeca: b.idPeca,
          url: b.url,
          // `b.date` é a data do LANCE, não a do pregão: sem o dia da varredura (o lote some
          // dela quando o pregão entra AO VIVO), trata como pregão atual — lances são poucos e
          // são justamente os que mais precisam do "Próximo".
          day: dayKeyByLotId.get(b.id) || today,
        });
    const rank = (day: string) => (!day ? 2 : day >= today ? 0 : 1);
    return filterLiveTargets([...byId.values()])
      .sort((a, b) => {
        const ra = rank(a.day);
        const rb = rank(b.day);
        if (ra !== rb) return ra - rb;
        if (ra === 0) return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; // próximos: mais cedo 1º
        return a.day > b.day ? -1 : a.day < b.day ? 1 : 0; // passados: mais recente 1º
      })
      .map(({ id, idPeca, url }) => ({ id, idPeca, url }));
  }, [watched.data, bids.data, dayKeyByLotId]);
  const lotDetailChunks = useMemo(() => {
    const chunks: (typeof lotDetailTargets)[] = [];
    for (let i = 0; i < lotDetailTargets.length; i += LOT_DETAILS_CHUNK)
      chunks.push(lotDetailTargets.slice(i, i + LOT_DETAILS_CHUNK));
    return chunks;
  }, [lotDetailTargets]);
  const lotDetailsData = useQueries({
    queries: lotDetailChunks.map((chunk) => ({
      queryKey: [
        "lot-details",
        chunk
          .map((t) => t.id)
          .sort()
          .join(","),
      ] as const,
      queryFn: () => fetchLotDetails({ data: { targets: chunk } }),
      // Só começa depois que a lista de lotes da home chegou (a tela útil vem primeiro; a leitura
      // ao vivo das casas é lenta e não deve competir com ela).
      enabled: lotsReady,
      staleTime: 3 * 60 * 1000,
      // Com lote começando em até 2 h (ou há menos de 1 h) relê a cada 5 min; com lote de hoje mais
      // distante, a cada 10 min — enquanto o app está aberto — valor atual, próximo lance e nº de lances ao vivo. Fora disso, só ao abrir a tela.
      refetchInterval: () =>
        chunk.some((t) => isHotLot(dayKeyByLotId.get(t.id), timeByLotId.get(t.id)))
          ? 5 * 60 * 1000
          : chunk.some((t) => dayKeyByLotId.get(t.id) === localTodayKey())
            ? 10 * 60 * 1000 // lote de hoje, pregão ainda distante: relê a cada 10 min
            : false,
      // Sempre rechecar ao abrir a tela (o conjunto já é pequeno/escopado — vigiados+lances).
      refetchOnMount: "always" as const,
      refetchOnWindowFocus: false,
    })),
    combine: combineLotDetails,
  });
  // Estado da leitura ao vivo por lote (v0.213.0): "loading" enquanto o bloco dele ainda não
  // respondeu (o valor mostrado é o da varredura/conta), "error" se o bloco falhou. Observadores
  // sem busca própria (`skipToken`) das MESMAS chaves de `lotDetailsData` (sem requisição extra).
  const liveStatusById = useQueries({
    queries: lotDetailChunks.map((chunk) => ({
      queryKey: [
        "lot-details",
        chunk
          .map((t) => t.id)
          .sort()
          .join(","),
      ] as const,
      // Observador só de leitura de estado: `enabled: false` (não busca nem renova sozinho), mas com
      // a MESMA `queryFn` — se um dia ele for quem dispara a busca, não quebra.
      queryFn: () => fetchLotDetails({ data: { targets: chunk } }),
      enabled: false,
    })),
    combine: (results) => {
      const out = new Map<string, "loading" | "error">();
      results.forEach((r, i) => {
        const st = r.isError ? "error" : lotsReady && r.status === "pending" ? "loading" : null;
        if (st) for (const t of lotDetailChunks[i]!) out.set(t.id, st);
      });
      return out;
    },
  });
  const liveLoadingCount = useMemo(() => {
    let n = 0;
    for (const v of liveStatusById.values()) if (v === "loading") n++;
    return n;
  }, [liveStatusById]);
  const liveErrorCount = useMemo(() => {
    let n = 0;
    for (const v of liveStatusById.values()) if (v === "error") n++;
    return n;
  }, [liveStatusById]);
  // Notas de IA / identificação / mercado / estado ainda a caminho (aparecem depois dos cards).
  const lotTablesLoading =
    lotsReady &&
    [lotAiQuery, lotIdentQuery, lotMarketQuery, lotConditionQuery].some((q) => !q.isSettled);
  const nextBidById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, d] of Object.entries(lotDetailsData)) if (d.nextBid) map.set(id, d.nextBid);
    return map;
  }, [lotDetailsData]);
  // Valor atual AO VIVO (VALOR_VALUE do peca.asp) — para VIGIADOS + LANCES, mesmo fetch que já
  // traz `nextBid`/`sold`. Mais fresco que `priceById` (varredura geral, cron 3×/dia) e cobre o
  // caso em que o leilão já está ao vivo e o lote some da listagem pública (`priceById` fica
  // sem entrada nesse caso). Usado como override em `currentPriceFor` abaixo.
  const currentValueById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, d] of Object.entries(lotDetailsData))
      if (d.currentValue) map.set(id, d.currentValue);
    return map;
  }, [lotDetailsData]);
  // "Atual" preferindo o valor AO VIVO (peca.asp) sobre o da varredura geral/conta, quando
  // disponível — ver comentário de `currentValueById`.
  const currentPriceFor = (id: string, fallback: string) => currentValueById.get(id) || fallback;
  // Nota da IA acompanha o PREÇO (vigiados + lances): a nota mistura raridade + oportunidade
  // e é dada com o preço do momento da avaliação (`lot_ai.eval_price`). Quando o valor atual
  // (ao vivo quando houver, senão varredura/vigia) sobe o bastante (`priceRoseSinceEval`,
  // `ai-reprice.ts`), pede a reavaliação desses lotes ao servidor (que reconfere a subida) e
  // grava as linhas novas direto no cache `queryKeys.lotAi`. Cada `id|preço` só é tentado 1× por
  // sessão (sem laço se a IA falhar). Nada acontece com a IA no modo "off".
  const repriceAttemptedRef = useRef<Set<string>>(new Set());
  const repriceRunningRef = useRef(false);
  useEffect(() => {
    if (aiMode === "off" || repriceRunningRef.current || !lotAiQuery.data) return;
    const aiRowById = new Map(lotAiQuery.data.map((r) => [r.id, r]));
    const info = new Map<
      string,
      {
        id: string;
        title: string;
        price: string;
        house: string;
        image: string | null;
        day: string;
      }
    >();
    for (const w of watched.data ?? [])
      if (w.id && w.title)
        info.set(w.id, {
          id: w.id,
          title: w.title,
          price: currentValueById.get(w.id) || priceById.get(w.id) || w.price,
          house: w.house,
          image: w.image,
          day: watchedDateToKey(w.date),
        });
    for (const b of bids.data ?? [])
      if (b.id && b.title && !info.has(b.id))
        info.set(b.id, {
          id: b.id,
          title: b.title,
          price: currentValueById.get(b.id) || priceById.get(b.id) || "",
          house: b.house,
          image: b.image,
          // `b.date` é a data do LANCE, não a do pregão — sem ela, só `dayKeyByLotId` decide.
          day: "",
        });
    const today = localTodayKey();
    const pending = [...info.values()].filter((l) => {
      // Pregão já encerrado: a nota não serve mais pra decidir lance — não gasta IA.
      const day = dayKeyByLotId.get(l.id) || l.day;
      if (day && day < today) return false;
      const row = aiRowById.get(l.id);
      // Nota com análise profunda só é refeita pelo botão "Analisar vigiados" (mostra o selo).
      if (!row || row.deep || !l.price) return false;
      if (repriceAttemptedRef.current.has(`${l.id}|${l.price}`)) return false;
      return priceRoseSinceEval(row.eval_price, parsePrice(l.price));
    });
    if (!pending.length) return;
    for (const l of pending) repriceAttemptedRef.current.add(`${l.id}|${l.price}`);
    repriceRunningRef.current = true;
    void (async () => {
      try {
        for (let i = 0; i < pending.length; i += 10) {
          const lots = pending.slice(i, i + 10).map(({ day: _day, ...l }) => l);
          const { rows } = await runRepriceLotAi({ data: { lots } });
          if (!rows.length) continue;
          const byId = new Map(rows.map((r) => [r.id, r]));
          queryClient.setQueriesData({ queryKey: queryKeys.lotAi }, (old: unknown) =>
            Array.isArray(old)
              ? [
                  ...old.map((r) => byId.get((r as { id: string })?.id) ?? r),
                  ...rows.filter((r) => !old.some((o) => (o as { id: string })?.id === r.id)),
                ]
              : old,
          );
        }
      } catch (error) {
        console.error("[lot-ai] reavaliação por subida de preço falhou", error);
      } finally {
        repriceRunningRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runRepriceLotAi/queryClient estáveis
  }, [
    aiMode,
    lotAiQuery.data,
    watched.data,
    bids.data,
    currentValueById,
    priceById,
    dayKeyByLotId,
  ]);
  // `priceById` (varredura geral) com o valor AO VIVO sobrescrevendo quando disponível — usado
  // pelas seções de "Meus lances" (`BidHouseSections`, que não tem preço próprio nenhum).
  const effectivePriceById = useMemo(() => {
    if (currentValueById.size === 0) return priceById;
    const map = new Map(priceById);
    for (const [id, value] of currentValueById) map.set(id, value);
    return map;
  }, [priceById, currentValueById]);
  // Status "Vendido" (tarja diagonal) — só para VIGIADOS + LANCES, casado por `id`
  // (${idLeilao}-${idPeca}) com `lot_sales` (fonte mais rica, com valor de venda).
  const soldTargets = useMemo(() => {
    const ids = new Set<string>();
    for (const w of watched.data ?? []) if (w.id) ids.add(w.id);
    for (const b of bids.data ?? []) if (b.id) ids.add(b.id);
    return [...ids];
  }, [watched.data, bids.data]);
  const soldTargetsKey = useMemo(() => soldTargets.slice().sort().join(","), [soldTargets]);
  const soldLots = useQuery({
    queryKey: ["sold-lots", soldTargetsKey] as const,
    queryFn: () => fetchSoldLots({ data: { ids: soldTargets } }),
    enabled: soldTargets.length > 0,
    staleTime: 3 * 60 * 1000,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const soldById = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of soldLots.data ?? []) map.set(r.lot_id, r.sold_price_raw?.trim() || "Vendido");
    // Fallback do peca.asp (mais rápido que lot_sales, único sinal para vigiados sem lance) —
    // já vem indexado por `id` (${idLeilao}-${idPeca}); só preenche o que a lot_sales ainda
    // não trouxe.
    for (const [id, d] of Object.entries(lotDetailsData)) {
      if (!d.sold) continue;
      if (!map.has(id)) map.set(id, d.sold);
    }
    return map;
  }, [soldLots.data, lotDetailsData]);
  // A URL do site da casa não vem na página de lances — casamos pelo nome da casa
  // com o que já lemos da varredura geral e dos vigiados.
  const houseUrlByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const lot of lots.data?.lots ?? [])
      if (lot.house && lot.houseUrl) map.set(lot.house, lot.houseUrl);
    for (const w of watched.data ?? [])
      if (w.house && w.houseUrl && !map.has(w.house)) map.set(w.house, w.houseUrl);
    return map;
  }, [lots.data, watched.data]);
  // Lances com a URL da casa e o horário do leilão preenchidos, prontos para o agrupamento
  // por casa (o horário ordena as casas, igual às outras telas).
  const bidsWithHouseUrl = useMemo(
    () =>
      (bids.data ?? []).map((b) => ({
        ...b,
        houseUrl: houseUrlByName.get(b.house) ?? "#",
        time: houseTimeFor(bidDayKey(b), b.house, b.idLeilao),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bidDayKey só lê dayKeyByLotId (já na lista)
    [bids.data, houseUrlByName, houseTimeByDayHouse, dayKeyByLotId],
  );

  // Visão "Lotes sem lance" do dia de hoje (ícone ao lado de Hoje) — persiste no navegador para
  // voltar nela ao reabrir a home (outro dia salvo simplesmente não casa com hoje).
  const [unsoldViewDay, setUnsoldViewDay, unsoldViewHydrated] = usePersistedState<string | null>(
    "home-unsold-view-day",
    null,
  );
  const todayUnsold = useTodayUnsold(lots.data?.lots ?? [], todayKey);
  // Filtro "Sem lance" da listagem do dia (ícone verde) — vale para o dia aberto, só na sessão.
  const [noBidFilter, setNoBidFilter] = useState(false);

  usePersistedScroll(
    `home:${tab}:${bidsViewDay ?? ""}:${unsoldViewDay ?? ""}`,
    navReady && !lots.isLoading && unsoldViewHydrated,
  );

  return {
    barsHidden,
    setBarsHidden,
    tab,
    setTab,
    setArtistFilter,
    headerRef,
    search,
    setSearch,
    lots,
    setDayBarHost,
    navFooterHost,
    setNavFooterHost,
    tabsBarRef,
    days,
    barDays,
    todayKey,
    dayPage,
    setDayPage,
    visitedPages,
    pageLoading,
    matchesSearch,
    watched,
    watchedList,
    searchNorm,
    albumFor,
    bids,
    setFinishedToggleHost,
    watchedIds,
    effectiveArtist,
    bidStatusById,
    houseBidFlags,
    showFinishedDays,
    artistFilter,
    bidsViewDay,
    unsoldViewDay,
    setUnsoldViewDay,
    todayUnsold,
    noBidFilter,
    setNoBidFilter,
    bidsWithHouseUrl,
    bidDayKey,
    futureCount,
    dayBarHost,
    refreshDay,
    refreshingDay,
    setBidsViewDay,
    refreshWatched,
    refreshingWatched,
    refreshBids,
    refreshingBids,
    refreshWatchedAndBids,
    refreshLotDetails,
    refreshingWatchedAndBids,
    statFilter,
    clearStatFilter,
    refreshingCollection,
    refreshCollectionMatches,
    toggleStatFilter,
    analyzeScope,
    analyzing,
    finishedToggleHost,
    toggleShowFinished,
    closeAllHouseSections,
    openAllHouseSections,
    closedHouseSections,
    toggleHouseSection,
    hiddenHouses,
    hideHouse,
    showHouse,
    showAllHouses,
    followedIds,
    toggleFollow,
    currentPriceFor,
    myBidById,
    nextBidById,
    liveStatusById,
    liveLoadingCount,
    liveErrorCount,
    lotTablesLoading,
    pending,
    aiFor,
    marketFor,
    conditionFor,
    demandFor,
    ownedFor,
    lookoutProps,
    lookoutAsk,
    setLookoutAsk,
    answerLookoutAsk,
    setOwnedPanelLot,
    editTags,
    soldById,
    toggle,
    loteById,
    effectivePriceById,
    albumById,
    searchScore,
    possibleTrashFor,
    setExcludeTarget,
    dismissTrashMutation,
    openHouses,
    verifiedHouses,
    houseArtist,
    housePrice,
    toggleVerified,
    toggleHouse,
    setHouseArtistFor,
    setHousePriceFor,
    closeAllHouses,
    stickyBelowHeader,
    bidsDayOpen,
    setBidsDayOpen,
    ownedPanelLot,
    ownedResolutionFor,
    collById,
    ownedCands,
    identityById,
    EMPTY_IDENTITY,
    collectionQuery,
    collectionLinksQuery,
    collectionFeedbackQuery,
    dismissCollectionMatchMutation,
    applyDecision,
    excludeTarget,
    excludeMutation,
    footerExtraHost,
    aiMode,
    aiProvider,
    refreshAll,
    refreshingAll,
    refreshPct,
    refreshPhase,
  };
}

export type DashboardData = ReturnType<typeof useDashboardData>;
