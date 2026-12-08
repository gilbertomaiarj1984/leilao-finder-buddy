// Server functions de IA: avaliação/identificação de lotes, tags, interesses do usuário e
// seleção de modo/provedor/modelo.
import { createServerFn } from "@tanstack/react-start";

import { requireAuth } from "@/lib/auth-middleware";
import { parseLotScope, type LotScope } from "@/lib/lot-scope";
import {
  isAiProvider,
  isAnthropicModel,
  isGeminiModel,
  type AiProvider,
  type AnthropicModel,
  type GeminiModel,
} from "./ai-provider";

// Identificação simplificada por IA (artista/álbum, `lot_ident`). UMA chamada só SUBMETE
// (Claude batch) ou GRAVA na hora (Gemini síncrono) — nunca espera o batch terminar, então
// o chamador (aqui, o botão manual "Atualizar tudo") só informa "enviado, completa sozinho"
// e segue. Mesma lógica de `cron.server.ts`/`step=aiident`, extraída em v0.84.0 pra
// `ai-ident-step.server.ts` e reaproveitada aqui.
export const runAiident = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(async ({ context }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { runAiIdentStep } = await import("./ai-ident-step.server");
    return await runAiIdentStep();
  });

/** Lista de interesses do usuário (artistas/álbuns/gêneros). Global. */
export const getUserInterests = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getUserInterests } = await import("./app-state.server");
    return await getUserInterests();
  });

/** Grava a lista completa de interesses (sobrescreve). */
export const setUserInterests = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator((input: { items?: string[] } | undefined) => ({
    items: Array.isArray(input?.items) ? input!.items.filter((s) => typeof s === "string") : [],
  }))
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setUserInterests } = await import("./app-state.server");
    return await setUserInterests(data.items);
  });

/** Avaliações da IA por lote (score/raridade/oportunidade/motivo/tags). Best-effort: [] em erro. */
export const getLotAi = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .inputValidator((input: { scope?: LotScope } | undefined) => ({ scope: parseLotScope(input) }))
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    try {
      const { getAllLotAiClient } = await import("./lot-ai.server");
      const { filterByLotScope } = await import("./lot-scope.server");
      return await filterByLotScope(await getAllLotAiClient(), data.scope);
    } catch (error) {
      console.error("[lot-ai] não foi possível ler as avaliações", error);
      return [];
    }
  });

/** Tracklist (faixas + fama) de UM lote, sob demanda — `getLotAi` só informa `hasTracklist`. */
export const getLotTracklist = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .inputValidator((input: { id?: string } | undefined) => {
    if (!input?.id || typeof input.id !== "string") throw new Error("Lote inválido.");
    return { id: input.id };
  })
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getLotTracklist } = await import("./lot-ai.server");
    return await getLotTracklist(data.id);
  });

/** Identificação simplificada da IA por lote (artista/álbum/ano). Best-effort: [] em erro. */
export const getLotIdent = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .inputValidator((input: { scope?: LotScope } | undefined) => ({ scope: parseLotScope(input) }))
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    try {
      const { getAllLotIdent } = await import("./lot-ident.server");
      const { filterByLotScope } = await import("./lot-scope.server");
      return await filterByLotScope(await getAllLotIdent(), data.scope);
    } catch (error) {
      console.error("[lot-ident] não foi possível ler as identificações", error);
      return [];
    }
  });

/** Edita manualmente as tags de um lote (add/remove pela UI). Devolve as tags gravadas. */
export const setLotTags = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator((input: { id?: string; tags?: unknown } | undefined) => {
    if (!input?.id || typeof input.id !== "string") throw new Error("Lote inválido.");
    const tags = Array.isArray(input.tags)
      ? input.tags.filter((t): t is string => typeof t === "string")
      : [];
    return { id: input.id, tags };
  })
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { updateLotTags } = await import("./lot-ai.server");
    return { id: data.id, tags: await updateLotTags(data.id, data.tags) };
  });

/**
 * Refaz a avaliação da IA de UM lote sob demanda (botão no painel de detalhes da nota).
 * Ignora o cache por título (sempre consulta de novo, mesmo sem mudança no título) — é
 * justamente para atualizar com base em informações novas do lote (imagem, texto). Usa o
 * provedor de IA PADRÃO do usuário. Depois da nota, roda a rotina da tracklist (faixas do
 * Discogs + fama). Devolve a linha gravada para o cliente atualizar o cache local sem reler tudo.
 */
export const reevaluateLot = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator(
    (
      input:
        | {
            id?: string;
            title?: string;
            price?: string;
            house?: string;
            image?: string | null;
            mode?: string;
            hint?: string;
          }
        | undefined,
    ) => {
      if (!input?.id || typeof input.id !== "string") throw new Error("Lote inválido.");
      if (!input.title || typeof input.title !== "string") throw new Error("Lote inválido.");
      return {
        id: input.id,
        title: input.title,
        price: typeof input.price === "string" ? input.price : "",
        house: typeof input.house === "string" ? input.house : "",
        image: typeof input.image === "string" ? input.image : null,
        mode: input.mode === "text" ? ("text" as const) : ("image" as const),
        hint: typeof input.hint === "string" ? input.hint.trim().slice(0, 600) : "",
      };
    },
  )
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { aiConfigured, evalLotsSync } = await import("./ai-eval.server");
    if (!aiConfigured()) {
      throw new Error("A IA não está configurada (nenhuma chave de provedor no servidor).");
    }
    const { getAiProvider } = await import("./app-state.server");
    const provider = await getAiProvider();
    const { upsertLotAi, getLotTracklist, toClientRow } = await import("./lot-ai.server");
    const { mode, hint, ...lot } = data;
    const { rows, error, served, switched } = await evalLotsSync([lot], provider, { mode, hint });
    const row = rows[0];
    if (!row) throw new Error(error || "A IA não conseguiu reavaliar este lote.");
    // A linha devolvida SUBSTITUI a do cache do cliente: `hasTracklist` precisa refletir as faixas
    // que o banco mantém (a avaliação não as gera).
    await upsertLotAi([row]); // não zera as faixas já gravadas
    const prevTracks = row.tracklist ?? (await getLotTracklist(row.id));
    // Qual IA deu a nota (e o motivo, se a fama das faixas falhar depois) — vai pro balão da UI.
    const ai = { provider: served ?? provider, model: row.model, switched };
    let marketFilled = false;
    let fame: { rated: boolean; used: typeof ai | null; error: string | null } | null = null;
    // Lote recém-avaliado (ex.: sem nota e sem faixas): completa com a rotina da tracklist —
    // faixas do Discogs + fama pela IA. Best-effort: falha aqui não derruba a reavaliação.
    if (row.album) {
      try {
        const { discogsConfigured } = await import("./discogs.server");
        if (discogsConfigured()) {
          // Mercado do Discogs ANTES das faixas: o release casado aqui é o que a tracklist usa.
          // Best-effort — falha do Discogs não impede as faixas (que têm a própria busca).
          try {
            const { fetchAndStoreMarket } = await import("./lot-market.server");
            await fetchAndStoreMarket({ id: row.id, album: row.album, title: data.title });
            marketFilled = true;
          } catch (marketError) {
            console.error(`[reevaluateLot] mercado de ${row.id} falhou`, marketError);
          }
          const { refreshLotTracklist } = await import("./tracklist-step.server");
          const r = await refreshLotTracklist(row.id, provider, true);
          return {
            row: { ...toClientRow({ ...row, tracklist: r.tracklist }) },
            tracklist: r.tracklist,
            ai,
            marketFilled,
            fame: { rated: r.rated, used: r.aiUsed, error: r.aiError },
          };
        }
      } catch (error) {
        console.error(`[reevaluateLot] tracklist de ${row.id} falhou`, error);
        fame = {
          rated: false,
          used: null,
          error: (error as Error)?.message?.slice(0, 200) ?? "erro",
        };
      }
    }
    return {
      row: toClientRow({ ...row, tracklist: prevTracks }),
      tracklist: prevTracks,
      ai,
      marketFilled,
      fame,
    };
  });

/**
 * Refresh manual da tracklist de UM lote (botão na visão das faixas): primeiro re-puxa as faixas
 * do Discogs e depois força a fama pela IA (se houver provedor). Devolve a lista gravada.
 */
export const refreshLotTracklistFn = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator((input: { id?: string; code?: string } | undefined) => {
    if (!input?.id || typeof input.id !== "string") throw new Error("Lote inválido.");
    return {
      id: input.id,
      code: typeof input.code === "string" ? input.code.trim().slice(0, 40) : "",
    };
  })
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { aiConfigured } = await import("./ai-eval.server");
    const { getAiProvider } = await import("./app-state.server");
    const { refreshLotTracklist } = await import("./tracklist-step.server");
    return await refreshLotTracklist(data.id, await getAiProvider(), aiConfigured(), data.code);
  });

/**
 * Reavalia a nota da IA de vigiados/lances cujo preço ATUAL (ao vivo, do `peca.asp`) subiu o
 * bastante desde a avaliação (`priceRoseSinceEval`, ver `ai-reprice.ts`) — a nota mistura
 * raridade + oportunidade, então fica otimista demais quando os lances sobem. Disparado pelo
 * cliente quando o valor ao vivo chega (a varredura do cron defasa e perde o lote quando o
 * pregão entra ao vivo). O servidor RECONFERE a subida contra `lot_ai.eval_price` (não confia
 * só no cliente), só reavalia lotes que JÁ têm avaliação (não gasta com lote nunca avaliado —
 * isso continua com o cron/"Analisar") e respeita o modo "off". Teto de 10 por chamada.
 */
export const repriceLotAi = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator(
    (
      input:
        | {
            lots?: {
              id?: string;
              title?: string;
              price?: string;
              house?: string;
              image?: string | null;
            }[];
          }
        | undefined,
    ) => ({
      lots: (Array.isArray(input?.lots) ? input!.lots : [])
        .filter(
          (l) =>
            l &&
            typeof l.id === "string" &&
            l.id &&
            typeof l.title === "string" &&
            l.title &&
            typeof l.price === "string",
        )
        .slice(0, 10)
        .map((l) => ({
          id: l.id as string,
          title: l.title as string,
          price: l.price as string,
          house: typeof l.house === "string" ? l.house : "",
          image: typeof l.image === "string" ? l.image : null,
        })),
    }),
  )
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const empty = {
      rows: [] as Awaited<ReturnType<typeof import("./lot-ai.server").getAllLotAiClient>>,
    };
    if (!data.lots.length) return empty;
    const { aiConfigured, evalLotsSync } = await import("./ai-eval.server");
    if (!aiConfigured()) return empty;
    const { getAiMode } = await import("./app-state.server");
    if ((await getAiMode()) === "off") return empty;
    const { getAllLotAiClient, upsertLotAi, toClientRow } = await import("./lot-ai.server");
    const { priceRoseSinceEval } = await import("./ai-reprice");
    const { parsePrice } = await import("./vinyl-parse");
    const byId = new Map((await getAllLotAiClient()).map((r) => [r.id, r]));
    const toEval = data.lots.filter((l) => {
      const row = byId.get(l.id);
      // Nota com análise profunda só é refeita pelo botão "Analisar vigiados" (aparece o selo
      // "nota desatualizada"): o reprice automático usa o prompt simples e a descaracterizaria.
      if (row?.deep) return false;
      return row ? priceRoseSinceEval(row.eval_price, parsePrice(l.price)) : false;
    });
    if (!toEval.length) return empty;
    try {
      const { resolveWatchedAiProvider } = await import("./ai-eval.server");
      const { rows } = await evalLotsSync(toEval, await resolveWatchedAiProvider());
      await upsertLotAi(rows); // não zera as faixas já gravadas
      return {
        rows: rows.map((r) => ({
          ...toClientRow(r),
          hasTracklist: Boolean(r.tracklist?.length) || (byId.get(r.id)?.hasTracklist ?? false),
        })),
      };
    } catch (error) {
      console.error("[lot-ai] falha ao reavaliar lotes por subida de preço", error);
      return empty;
    }
  });

/**
 * Análise PROFUNDA dos vigiados (botão "Analisar vigiados", um DIA por vez, escolhido na tela):
 * vigiados + lotes com lance. O cliente manda os lotes já com o PREÇO a avaliar (valor atual com
 * lance meu ganhando; próximo lance nos demais — ver `deepPriceFor`). Aqui o servidor busca o
 * texto COMPLETO de cada lote no catálogo da casa e roda o prompt profundo (`ai-eval.server.ts`):
 * nota + descritivo do álbum + estado + sinergia + análise de preço. Só entra o que ainda não tem
 * análise profunda (ou cujo preço subiu o bastante); `redo` refaz tudo. Teto de 12 por chamada
 * (o cliente repete em laço). O cron e os demais botões NÃO passam por aqui.
 */
export const analyzeWatchedDay = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .inputValidator(
    (
      input:
        | {
            lots?: {
              id?: string;
              idPeca?: string;
              url?: string;
              title?: string;
              price?: string;
              house?: string;
              image?: string | null;
            }[];
            mode?: string;
            redo?: boolean;
            provider?: string;
          }
        | undefined,
    ) => ({
      lots: (Array.isArray(input?.lots) ? input!.lots : [])
        .filter(
          (l) => l && typeof l.id === "string" && l.id && typeof l.title === "string" && l.title,
        )
        .slice(0, 12)
        .map((l) => ({
          id: l.id as string,
          idPeca: typeof l.idPeca === "string" ? l.idPeca : "",
          url: typeof l.url === "string" ? l.url : "",
          title: l.title as string,
          price: typeof l.price === "string" ? l.price : "",
          house: typeof l.house === "string" ? l.house : "",
          image: typeof l.image === "string" ? l.image : null,
        })),
      mode: input?.mode === "text" ? ("text" as const) : ("image" as const),
      redo: input?.redo === true,
      provider: isAiProvider(input?.provider) ? input.provider : null,
    }),
  )
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const base = {
      rows: [] as Awaited<ReturnType<typeof import("./lot-ai.server").getAllLotAiClient>>,
      evaluated: 0,
      failed: 0,
      failedIds: [] as string[],
      skipped: 0,
      remaining: 0,
      served: null as AiProvider | null,
      switched: false,
      error: null as string | null,
      attemptErrors: {} as Partial<Record<AiProvider, string>>,
    };
    if (!data.lots.length) return base;
    const { aiConfigured, evalLotsSync } = await import("./ai-eval.server");
    if (!aiConfigured()) {
      throw new Error("A IA não está configurada (nenhuma chave de provedor no servidor).");
    }
    // Análise dos vigiados: usa a IA própria deles (ou a padrão), não a escolhida no topo.
    const { resolveWatchedAiProvider } = await import("./ai-eval.server");
    const provider = data.provider ?? (await resolveWatchedAiProvider());
    const { getAllLotAiClient, upsertLotAi, toClientRow } = await import("./lot-ai.server");
    const { priceRoseSinceEval } = await import("./ai-reprice");
    const { parsePrice } = await import("./vinyl-parse");
    const byId = new Map((await getAllLotAiClient()).map((r) => [r.id, r]));
    const toEval = data.lots.filter((l) => {
      if (data.redo) return true;
      const row = byId.get(l.id);
      return !row?.deep || priceRoseSinceEval(row.eval_price, parsePrice(l.price));
    });
    const skipped = data.lots.length - toEval.length;
    if (!toEval.length) return { ...base, skipped };

    // Texto COMPLETO de cada lote: 1 leitura de catálogo por leilão (a descrição da casa).
    const { parseAuctionRef, fetchCatalogData } = await import("./leiloesbr-catalog.server");
    const byAuction = new Map<string, { domain: string; idLeilao: string }>();
    for (const l of toEval) {
      const ref = l.url ? parseAuctionRef(l.url) : null;
      if (ref) byAuction.set(`${ref.domain}|${ref.idLeilao}`, ref);
    }
    const catalogs = new Map<string, Awaited<ReturnType<typeof fetchCatalogData>>>();
    await Promise.all(
      [...byAuction].map(async ([key, ref]) => {
        try {
          catalogs.set(key, await fetchCatalogData(ref.domain, ref.idLeilao, Date.now() + 20_000));
        } catch (error) {
          console.error(`[analyzeWatchedDay] catálogo do leilão ${ref.idLeilao} falhou`, error);
        }
      }),
    );
    const fullText = new Map<string, string>();
    for (const l of toEval) {
      const ref = l.url ? parseAuctionRef(l.url) : null;
      const text = ref ? catalogs.get(`${ref.domain}|${ref.idLeilao}`)?.get(l.idPeca)?.text : "";
      fullText.set(l.id, text?.trim() || l.title);
    }

    const { rows, served, switched, failed, failedIds, error, attemptErrors } = await evalLotsSync(
      toEval.map(({ idPeca: _idPeca, url: _url, ...lot }) => lot),
      provider,
      { mode: data.mode, deep: { fullText } },
    );
    await upsertLotAi(rows); // não zera as faixas já gravadas
    // A avaliação sem faixas não as apaga no banco: o cliente também as mantém.
    const out = rows.map((r) => ({
      ...toClientRow(r),
      hasTracklist: Boolean(r.tracklist?.length) || (byId.get(r.id)?.hasTracklist ?? false),
    }));
    return {
      ...base,
      rows: out,
      evaluated: rows.length,
      failed,
      failedIds: failedIds ?? [],
      skipped,
      served,
      switched,
      error,
      attemptErrors,
    };
  });

/** Modo da avaliação por IA da rodada automática: "off" | "all" | "watched". Global. */
export const getAiMode = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getAiMode } = await import("./app-state.server");
    return await getAiMode();
  });

/** Grava o modo da IA (valida contra os valores permitidos). */
export const setAiMode = createServerFn({ method: "POST" })
  .inputValidator((input: { mode?: string } | undefined) => {
    const allowed = ["off", "all", "watched"] as const;
    const mode = input?.mode;
    if (typeof mode !== "string" || !(allowed as readonly string[]).includes(mode)) {
      throw new Error("Modo da IA inválido.");
    }
    return { mode: mode as (typeof allowed)[number] };
  })
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setAiMode } = await import("./app-state.server");
    return await setAiMode(data.mode);
  });

/** Provedor de IA PADRÃO: "anthropic" (Claude) | "gemini" (Google). Global. */
export const getAiProvider = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }): Promise<AiProvider> => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getAiProvider } = await import("./app-state.server");
    return await getAiProvider();
  });

/** IA própria de vigiados + lances + "de olho"; `null` = segue a IA padrão. */
export const getAiProviderWatched = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }): Promise<AiProvider | null> => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getAiProviderWatched } = await import("./app-state.server");
    return await getAiProviderWatched();
  });

/** Grava a IA dos vigiados (`provider` ausente/null = voltar a seguir a padrão). */
export const setAiProviderWatched = createServerFn({ method: "POST" })
  .inputValidator((input: { provider?: string | null } | undefined) => {
    if (input?.provider == null) return { provider: null };
    if (!isAiProvider(input.provider)) throw new Error("Provedor de IA inválido.");
    return { provider: input.provider };
  })
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setAiProviderWatched } = await import("./app-state.server");
    return await setAiProviderWatched(data.provider);
  });

/** Grava o provedor de IA padrão (valida contra os provedores conhecidos). */
export const setAiProvider = createServerFn({ method: "POST" })
  .inputValidator((input: { provider?: string } | undefined) => {
    if (!isAiProvider(input?.provider)) throw new Error("Provedor de IA inválido.");
    return { provider: input.provider };
  })
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setAiProvider } = await import("./app-state.server");
    return await setAiProvider(data.provider);
  });

/** Modelo do Gemini escolhido (Flash-Lite/Flash/Pro, do mais barato ao mais caro). Global. */
export const getGeminiModel = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }): Promise<GeminiModel> => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getGeminiModel } = await import("./app-state.server");
    return await getGeminiModel();
  });

/** Grava o modelo do Gemini escolhido (valida contra os modelos conhecidos). */
export const setGeminiModel = createServerFn({ method: "POST" })
  .inputValidator((input: { model?: string } | undefined) => {
    if (!isGeminiModel(input?.model)) throw new Error("Modelo de Gemini inválido.");
    return { model: input.model };
  })
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setGeminiModel } = await import("./app-state.server");
    return await setGeminiModel(data.model);
  });

/** Modelo do Claude escolhido (Haiku 5.5/4.5). Global. */
export const getAnthropicModel = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }): Promise<AnthropicModel> => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { getAnthropicModel } = await import("./app-state.server");
    return await getAnthropicModel();
  });

/** Grava o modelo do Claude escolhido (valida contra os modelos conhecidos). */
export const setAnthropicModel = createServerFn({ method: "POST" })
  .inputValidator((input: { model?: string } | undefined) => {
    if (!isAnthropicModel(input?.model)) throw new Error("Modelo do Claude inválido.");
    return { model: input.model };
  })
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { setAnthropicModel } = await import("./app-state.server");
    const result = await setAnthropicModel(data.model);
    const { invalidateAnthropicModelCache } = await import("./ai-provider.server");
    invalidateAnthropicModelCache();
    return result;
  });

/**
 * Análise SOB DEMANDA de um dia (e opcionalmente de UMA casa desse dia): avalia NA HORA,
 * de forma síncrona, só os lotes AINDA NÃO avaliados (reaproveita o cache por título).
 * Roda mesmo com a IA automática desligada. Processa até `max` lotes por chamada e devolve
 * `remaining` (não avaliados que ficaram de fora) para o cliente repetir em laço.
 */
export const analyzeOnDemand = createServerFn({ method: "POST" })
  .inputValidator(
    (
      input:
        | { day?: string; house?: string; max?: number; provider?: string; watched?: boolean }
        | undefined,
    ) => {
      const day = typeof input?.day === "string" ? input.day.trim() : "";
      const watched = input?.watched === true;
      if (!day && !watched) throw new Error("Dia obrigatório.");
      return {
        day,
        watched,
        house: typeof input?.house === "string" && input.house.trim() ? input.house.trim() : null,
        max: Math.min(Math.max(Number(input?.max) || 25, 1), 50),
        // Provedor escolhido na hora (opcional): senão usa o padrão do `app_state`.
        provider: isAiProvider(input?.provider) ? input.provider : null,
      };
    },
  )
  .middleware([requireAuth])
  .handler(async ({ context, data }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { aiConfigured, selectLotsToEvaluate, evalLotsSync, loadContextMasks } =
      await import("./ai-eval.server");
    if (!aiConfigured()) {
      throw new Error("A IA não está configurada (nenhuma chave de provedor no servidor).");
    }
    const { getAiProvider } = await import("./app-state.server");
    const provider = data.provider ?? (await getAiProvider());
    const { scrapeVinylLots } = await import("./leiloesbr-scrape.server");
    const { getAllLotAiLean, upsertLotAi } = await import("./lot-ai.server");
    const [snapshot, aiRows] = await Promise.all([scrapeVinylLots(false), getAllLotAiLean()]);

    // Recorta o dia (e a casa, quando informada) e seleciona só o que falta avaliar.
    // Modo `watched`: vigiados ∪ lances — inclui os que NÃO estão na varredura geral (casas
    // parceiras/catálogos), que de outro modo nunca receberiam nota.
    let scope: { id: string; title: string; price: string; house: string; image: string | null }[];
    if (data.watched) {
      const { listWatchedFromSite } = await import("./leiloesbr-watch.server");
      const { listMyBidsFromSite } = await import("./leiloesbr-bids.server");
      const [w, b] = await Promise.all([
        listWatchedFromSite().catch((error: unknown) => {
          console.error("[analyzeOnDemand] falha ao listar vigiados", error);
          return [];
        }),
        listMyBidsFromSite().catch((error: unknown) => {
          console.error("[analyzeOnDemand] falha ao listar lances", error);
          return [];
        }),
      ]);
      const byId = new Map(snapshot.lots.map((lot) => [lot.id, lot]));
      const merged = new Map<
        string,
        { id: string; title: string; price: string; house: string; image: string | null }
      >();
      for (const l of [...w, ...b]) {
        merged.set(l.id, byId.get(l.id) ?? { ...l, price: "price" in l ? l.price : "" });
      }
      scope = [...merged.values()];
    } else {
      scope = snapshot.lots.filter(
        (lot) => lot.dayKey === data.day && (!data.house || lot.house === data.house),
      );
    }
    const pending = selectLotsToEvaluate(
      scope,
      aiRows,
      Number.MAX_SAFE_INTEGER,
      undefined,
      await loadContextMasks(),
    );
    const toEval = pending.slice(0, data.max);
    if (!toEval.length) {
      return {
        evaluated: 0,
        remaining: 0,
        scope: scope.length,
        served: null,
        switched: false,
        failed: 0,
        error: null,
        attemptErrors: {},
      };
    }

    const { rows, served, switched, failed, error, attemptErrors } = await evalLotsSync(
      toEval,
      provider,
    );
    const evaluated = await upsertLotAi(rows);
    return {
      evaluated,
      remaining: Math.max(0, pending.length - toEval.length),
      scope: scope.length,
      // Qual provedor de fato atendeu (para a UI) e se houve failover por falta de créditos.
      served,
      switched,
      // Quantos lotes a IA NÃO conseguiu avaliar (erro/vazio) e o motivo — a UI distingue
      // "a IA falhou" de "nada pendente" (evita o falso "já avaliado").
      failed,
      error,
      // Motivo de cada provedor pulado/que falhou até o que atendeu (ver `runText`).
      attemptErrors,
    };
  });

/** Lotes que a IA visual marcou como "não parece vinil" (pregões pequenos). Best-effort: [] em erro. */
export const getNotVinylMarks = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(async ({ context }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    try {
      const { getNotVinylMarks: read } = await import("./vinyl-check.server");
      return await read();
    } catch (error) {
      console.error("[vinyl-check] não foi possível ler as marcas", error);
      return [];
    }
  });

/**
 * Roda a checagem visual AGORA (botão do Painel de IA): confere até 40 lotes de pregões com menos
 * de 10 lotes por chamada; o cliente repete até `done`. Vale para os pregões que já estão no sistema.
 */
export const runVinylCheckNow = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(async ({ context }) => {
    const { assertAllowed } = await import("./access.server");
    assertAllowed(context.claims?.["email"] as string | undefined);
    const { runVinylCheckStep } = await import("./vinyl-check.server");
    return await runVinylCheckStep(40);
  });
