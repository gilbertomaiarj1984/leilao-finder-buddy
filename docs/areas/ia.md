# IA — avaliação, identificação, modo e provedores

> Parte das notas de desenvolvimento — índice em `docs/notas-desenvolvimento.md`.
> Atualize esta página ao mudar a mecânica desta área.

## IA (avaliação, identificação, modo)

**Multi-provedor (v0.27.0):** o app usa **Claude (Anthropic)** OU **Gemini (Google)** — camada
plugável em **`ai-provider.server.ts`** (+ metadados client-safe em `ai-provider.ts`). Modelos
baratos por padrão: **`claude-haiku-5-5`** (`ANTHROPIC_API_KEY`, override `ANTHROPIC_MODEL`) e
**`gemini-3.1-flash-lite`** (`GEMINI_API_KEY`, override `GEMINI_MODEL`, mas a UI tem
precedência — ver bullet do seletor de modelo abaixo). **Opcional:** sem NENHUMA
chave, tudo faz **no-op** e o app segue normal (`aiConfigured` = "qualquer provedor").

- **Groq (free tier, v0.178.0):** terceiro provedor (`GROQ_API_KEY`, override `GROQ_MODEL`; padrão
  `openai/gpt-oss-120b`, só texto; o Llama 4 Scout deu 404 em produção na v0.178.0 — liste os ids reais
  com `GET api.groq.com/openai/v1/models`). v0.179.0: modelos de raciocínio recebem `reasoning_effort`
  baixo e `max_tokens + 2048` de folga (senão `content` vem vazio e a fama das faixas/avaliação falham
  em silêncio); **Limites do free tier (doc oficial, `rate-limits`): `gpt-oss-120b` e `qwen3.8-27b` = 30 RPM, 1K req/dia, 8K tokens/min, 200K tokens/dia; imagem = 2048 tokens; 429 vira failover.** Confirmado na doc: Qwen3.8 tem visão (até 3 imagens), `reasoning_effort` `none` e JSON mode; gpt-oss aceita `low`. A capa só vai ao modelo de visão (`GROQ_VISION_MODEL`, padrão `qwen/qwen3.8-27b`, visão confirmada na doc): chamadas com capa usam esse modelo e, se o Groq responder 400/404, seguem só com o texto no `GROQ_MODEL`. Adaptador `runGroq` em `ai-provider.server.ts`:
  REST OpenAI-compatível (`api.groq.com/openai/v1/chat/completions`, `response_format: json_object`
  quando `req.json`, capa como `image_url` — URL só se passar em `isSafeImageUrl`), retry nos 5xx;
  429 do free tier vira quota → failover. **Um só modelo, sem seletor/persistência** (a caixa de IA
  só grava o provedor). Ordem canônica: Claude → Gemini → Groq. Roda **síncrono** no cron
  (`firstSyncProvider`/`effectiveProvider`); o fallback do Claude sem créditos usa o primeiro
  provedor síncrono configurado, não mais o Gemini fixo.
- **Balão com a IA usada (v0.180.0):** `formatAiUsed` (`ai-provider.ts`, client-safe) gera o sufixo `· IA: <provedor> <modelo>` dos balões de análise por dia/casa (`use-ai-actions.ts`), refazer nota (`ai-score.tsx`, devolve `ai` + `fame`) e atualizar faixas (`tracklist-refresh.tsx`, devolve `aiUsed`/`aiError`). A fama (`rateFameDetailed`) tenta 2× (com e sem modo JSON) e devolve o motivo da falha em vez de engoli-lo em silêncio.
- **Mercado Discogs sob demanda (v0.180.0):** `fetchAndStoreMarket` (`lot-market.server.ts`) é o ponto único que consulta o Discogs e grava `lot_market`; o cron `step=market` (12 lotes/rodada, 3×/dia) e `reevaluateLot` (refazer a nota; roda antes das faixas, best-effort) o usam. A análise em massa (dia/casa) NÃO consulta o Discogs: esses lotes ficam sem o bloco de mercado até o cron passar.
- **`runText(req, provider)`** é o ponto único: recebe uma requisição NEUTRA (`AiRequest`:
  system + texto + imagem opcional) e devolve `{text, provider, model, switched}`. Adaptadores:
  Anthropic via `@anthropic-ai/sdk` (`messages.create`); Gemini via **REST**
  (`generativelanguage.googleapis.com/v1beta`, header `x-goog-api-key`, sem dep nova) — como o
  Gemini **não** busca URL de imagem, a capa é baixada e enviada **inline (base64)**; usa
  `responseMimeType:json` e `thinkingConfig.thinkingBudget:0` (tenta desligar o "thinking").
  - ⚠️ **Gemini "não retorna nada" (corrigido v0.28.1):** o `thinkingBudget:0` NÃO é confiável
    no alias `gemini-flash-latest` (hoje um flash mais novo) — o modelo gasta o orçamento de
    saída "pensando" e estoura o teto **antes de emitir a resposta** (`finishReason:MAX_TOKENS`
    com `parts` vazio), o que virava `""` → parse `null` → app tratava como "nada a fazer"
    (falso "já avaliado" / "nada a mudar"). Correções em `runGemini`: (1) **folga de orçamento**
    `maxOutputTokens = max(req.maxTokens + 4096, 8192)`; (2) **não devolver `""` em silêncio** —
    inspeciona `candidates[0].finishReason` / `promptFeedback.blockReason` e **lança erro** com o
    motivo real. O descritivo da coleção subiu para `maxTokens:4096` (`buildCollectionRequest`).
- **Failover automático por quota OU indisponibilidade transitória** (v0.28.2): dispara em
  `isQuotaError` (429/402/"credit balance"/…) **e** `isTransientError` (500/502/503/504,
  "unavailable"/"overloaded"/"high demand"/"try again"/"timeout"). O provedor pedido falha →
  tenta o outro configurado; `switched`/`served` sobem à UI (toast "X indisponível — usei Y").
  Além disso, `runGemini` faz **retry com backoff** (3 tentativas: 800ms, 1600ms) para erros
  transitórios ANTES de propagar — útil quando o Gemini é o único provedor. Motivo real:
  `503 UNAVAILABLE "This model is currently experiencing high demand"` do `gemini-flash-latest`.
  Erros não-transitórios/não-quota (400/401/403, prompt bloqueado, parsing) propagam (por-item).
- ~~Downgrade de modelo dentro do Gemini~~ (removido na v0.143.1): o `gemini-2.5-flash-lite` desliga em
  16/out/2026; quota estourada vai direto para o failover de provedor.
- **Provedor PADRÃO** persistido em `app_state.ai_provider` (`getAiProvider`/`setAiProvider`;
  precedência: `app_state` → env `AI_PROVIDER` → `anthropic`). **Seletor único no header**
  (`AiProviderSelect`, na home, Coleção e Vinil Analytics) — é a **ÚNICA** forma de escolher a
  IA. Todo recurso do site usa esse provedor: os síncronos sob demanda leem o `aiProvider` do
  seletor no cliente; os assíncronos (cron) e as rotinas de servidor leem `resolveAiProvider()`
  (o padrão em `app_state`). **NÃO existe mais o diálogo "qual IA usar?"** por ação
  (`AiProviderDialog`/`useAiProviderPicker` foram removidos no v0.41.0 — a seleção por ação se
  confundia; agora só o topo decide).
- **Caixa única de IA + modelo (v0.121.0):** `AiModelSelect` (`ai-provider-controls.tsx`)
  substitui `AiProviderSelect` + `GeminiModelSelect` nas 3 telas (home/Coleção/Analytics).
  Um Select agrupado por provedor, cada opção com preço (US$/1M tok in/out); escolher grava
  provedor (`ai_provider`) + modelo daquele provedor (`gemini_model` / **`anthropic_model`**, novo,
  em `app_state`) e o componente cuida das queries sozinho. Opções (`ai-provider.ts`):
  Claude **só Haiku 5.5** $0,10/$0,50 (≤100K tok de prompt; **padrão**; roda com `thinking:
  disabled` pra não gastar saída pensando) — o Haiku 4.5 ($1/$5) foi removido por custo (v0.121.1), valor salvo/env de 4.5 cai no 5.5;
  Gemini Flash-Lite 3.1 $0,25/$1,50 (**padrão**, o mais barato sem prazo de desligamento) e
  Flash-Lite 3.5 ~$0,30/$2,50 (⚠️ id vindo de fontes públicas, **não testado** — se der 400,
  volte pro 3.1). Saíram: `gemini-2.5-flash-lite` (desliga 16/out/2026; segue só como downgrade
  interno de quota, e se ele falhar o erro ORIGINAL é propagado pro failover) e
  `gemini-flash-latest` (o mais caro). Valor salvo fora da lista cai no padrão. O modelo do Claude é
  lido por `resolveAnthropicModel` (cache de 30s) tanto no síncrono quanto nos batches. Footer
  global sem rolagem horizontal (controles quebram linha; "Atualizado" fica junto da versão).
- **Modelo do Gemini escolhível (v0.69.2, lista corrigida no v0.69.4):** `GeminiModelSelect`
  (`ai-provider-controls.tsx`), ao lado do `AiProviderSelect` nas mesmas 3 telas — sempre
  visível, mesmo com Claude escolhido (o failover por quota pode acabar caindo no Gemini).
  Lista `GEMINI_MODELS`/`GEMINI_MODEL_LABELS` (`ai-provider.ts`), do MAIS BARATO pro MAIS CARO:
  `gemini-2.5-flash-lite` $0,10/$0,40 (mais barato, mas desliga em 16/out/2026 — geração 2.5
  inteira), `gemini-3.1-flash-lite` $0,25/$1,50 (**padrão de fábrica**, sem prazo de
  desligamento anunciado), `gemini-flash-latest` ~$0,75/$3,75 (alias histórico, mais caro).
  ⚠️ **v0.69.2 tentou uma lista de 6 ids** (`gemini-flash-lite-latest`, `gemini-3.1-flash-lite`,
  `gemini-3.5-flash-lite`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`) escolhidos
  por busca na web (aggregators de preço, não a doc oficial). Testado em produção pelo usuário
  no mesmo dia: `gemini-flash-lite-latest` (o padrão escolhido) e `gemini-3.5-flash-lite`
  voltam **400 INVALID_ARGUMENT** (não existem de verdade pra API) — quebrou a análise por IA
  até o usuário reportar o toast de erro; `gemini-3.1-flash-lite` funciona (confirmado
  rodando); os outros três nunca foram testados. **Lição:** nome de modelo "provável" achado
  em busca na web não é confiável — 400 (não-quota/não-transitório) propaga direto sem
  failover, então um id inventado quebra a chamada sem aviso prévio. v0.69.4 reverteu a lista
  pra só os TRÊS ids confirmados citados acima; **não adicionar um novo sem testar contra a
  API de verdade primeiro**. Persistido em `app_state.gemini_model` (`getGeminiModel`/
  `setGeminiModel` em `app-state.server.ts`, MESMO padrão de precedência do provedor:
  `app_state` → env `GEMINI_MODEL` → padrão de fábrica). Resolvido UMA VEZ por rodada síncrona
  (não por lote) via `resolveGeminiModel()` (`ai-eval.server.ts`, mesmo padrão de
  `resolveAiProvider`) dentro de cada função `*Sync` — os chamadores (rotas sob demanda, cron,
  `lot-condition`/`lot-sales`) não precisaram mudar. `runText`/`runOne` ganharam um 3º
  parâmetro opcional `geminiModel` que só é usado quando o provedor efetivamente tentado
  (pedido OU failover) é o Gemini.
- **Cron:** Claude usa **Batches** (assíncrono, ~50% mais barato); Gemini roda **síncrono** em
  bloco (`GEMINI_SYNC_CAP`, o laço do cron chama de novo até esgotar). Se o Claude estiver sem
  créditos no `submit`, o cron cai para o Gemini síncrono.

- **Avaliação completa — `lot_ai`** (`ai-eval.server.ts` + `lot-ai.server.ts`): via **Batches
  API** (~50% do preço, assíncrona), **1 request por lote** (`custom_id = lots.id`). Cache por
  título (`title_hash` djb2→base36; só reavalia lote sem linha ou com título mudado,
  `selectLotsToEvaluate`). Saída: `score`(0-100), `rarity`(`comum`/`interessante`/`raro`/
  `muito_raro`), `deal`, `album` ("Artista - Álbum"), `reason`, `tags[]` (`parseEvalObject`,
  tolerante a cercas). **Visão:** capa http(s) vai como bloco `image` (antes do texto) para
  identificar o disco (`usableImage` descarta `data:`).
- **Contexto no prompt da avaliação (v0.142.0):** `buildUserPrompt(lot, ctx)` junta ao JSON do lote o
  bloco `contexto` (`ai-context.ts`, puro): `estado` (disco/capa/encarte/nota de `lot_condition`),
  `mercado_discogs_brl` (preço sugerido da condição do disco — G+ quando o estado é desconhecido —,
  `want`/`have`, ano, anúncios à venda, de `lot_market.suggested_by_condition`), `frete_estimado_brl`
  (R$ 25 Sudeste / R$ 35 demais, pela UF de `lots`), `lote_brl` (valor do lote, sem frete),
  `referencia_com_frete_brl` (sugerido + frete) e `razao_lote_vs_referencia` (≤ 0,7 barato, ≥ 1,15 caro — as
  mesmas faixas e a mesma regra do `marketDeal`, desde a v0.167.0; `PROMPT_VERSION` 4). Dado ausente não entra no JSON.
  Carregado na hora do envio (`loadLotContexts`, por ids; best-effort — falha = prompt sem contexto,
  como antes); o Batches congela o contexto no submit. **Versão do prompt:** `PROMPT_VERSION`
  (`ai-context.ts`) vira sufixo do hash (`evalHash` = `titleHash.p3`); subir o número reavalia a
  base inteira (até 800 lotes por rodada). Dados voláteis (have/want, preços) ficam fora do hash de
  propósito. **Ordem do cron:** `aieval`/`tracklist`/`fame` rodam depois de `aiident`, `market`,
  `condition`, `sales` e `reident` (`refresh.yml`) — senão a primeira avaliação sairia sem contexto.
  **Descrição do lote (v0.147.0):** bloco `descricao` → `descricao_do_lote`, vindo de
  `lot_condition.description` (texto do catálogo gravado pelo `step=condition`; vazio quando só repete o
  título). Blocos novos do app entram ligados numa config já salva (`PanelConfig.blocksSeen`).
  **Vendas passadas (v0.148.0):** bloco `vendas` → `vendas_passadas_brl` (`{n_vendas, menor, mediana,
maior, ultima_venda, ultima_venda_em, n_estado_parecido, mediana_estado_parecido,
razao_preco_vs_mediana}`), calculado por `past-sales.server.ts` (`loadPastSales`, índice do Analytics
  em cache de 30s, descartado quando o usuário grava apelido/correção/exclusão — `app-state.server.ts`).
  O lote é posicionado pelo MESMO `makeSalePlacer` do Analytics (identidade: `lot_ident` > `lot_ai.album`
  > título; sem "Artista - Álbum" no título e sem identificação, não casa). Balaios (não classificados,
  > lote, coletâneas, álbum não identificado) nunca entram. Na UI: `PastSalesBlock` em `ScoreDetails`
  > (`useLotPastSales`, busca ao abrir o detalhe) com o link «ver no Analytics».
  > **Perfil do colecionador (v0.149.0):** bloco `colecionador` → `perfil_do_colecionador` (ver
  > `docs/areas/de-olho.md`); `collector-profile.server.ts` lê interesses, De olho (+ vínculos), Coleção
  > e a lista de termos negados a cada lote de lotes (sem cache) e `profileForLot` devolve só o resultado por lote.
  > Ainda fora do prompt: tracklist e correções do usuário (ver `docs/pendencias.md`).
- **Painel de IA — `/ia-painel` (v0.143.0):** configuração em `app_state.ai_panel` (`PanelConfig`,
  `ai-panel-config.ts`; `getAiPanelConfig` com cache de 30s, `setAiPanelConfig` normaliza tudo).
  Abas: **Blocos de contexto** (ordem/campos do bloco `contexto`; `contextForPrompt(ctx, preço,
cfg)` respeita `blocks` e `hiddenFields`), **Correlação de condições** (`rules` do usuário —
  frase com `*` — somam às `TEXT_RULES` do app, que podem ser desligadas em `disabledRules`; ver
  `docs/areas/grading-e-estado.md`), **Frete e padrões** (`freight`, `defaultCond`) e **Modelo e
  modo** (`AiModeSelect` = `app_state.ai_mode`, `AiModelSelect` = provedor+modelo; gravam na hora,
  fora do botão Salvar). Onde a configuração vale: contexto do prompt (`loadLotContexts`), passo
  `condition`, `captureFinishedSales` (estado das vendas), fallback de estado no cliente, `marketFor`
  (home, Análise, diálogo do De olho) e o resumo diário (`dealFor` recalcula o "vs. mercado").
  **Mudar a configuração não reavalia a base**: o hash só leva `PROMPT_VERSION`. Para refazer as
  notas com a configuração nova, suba `PROMPT_VERSION` (`ai-context.ts`). Nota gravada com o contexto
  indisponível leva `x` no hash (`evalHash(title, false)`) e volta para a fila.
  ⚠️ `lot_ident.title_hash` é o `titleHash` PURO; só `lot_ai` usa `evalHash`. `selectLotsToEvaluate`
  recebe a função de hash (5º parâmetro) justamente para a identificação não usar a da avaliação.
- **Checagem visual "é vinil?" — `lot_vinyl_check` (v0.209.0):** pregão (`idLeilao`) com MENOS de 10 lotes no que o app capturou (`smallAuctionIds`, `vinyl-check.ts`) costuma ser loja que mistura itens. `step=vinylcheck` (`runVinylCheckStep`, `vinyl-check.server.ts`; síncrono, 40 lotes/chamada, provedor padrão, sem Batches; respeita IA "desligada") manda a CAPA de cada lote ainda sem veredicto e grava `is_vinyl`/`confidence`/`reason` (título mudou ⇒ refaz). Só MARCA: `isFlaggedNotVinyl` (não é vinil e confiança ≠ baixa) vira o selo "🖼 IA: não parece vinil" (`ExclusionSignal.source = "ai-visual"`, `trashBadgeLabel`), nada é escondido/apagado (Giba: ocultar de vez só depois de algumas rodadas confirmadas). **Retroativo:** o botão «Conferir pregões pequenos agora» (Painel de IA > Modelo e modo, `runVinylCheckNow`) repete a mesma passada até esvaziar a fila. **Aprendizado:** `possibleTrashWithVinylCheck` injeta os veredictos "não é vinil" como lotes excluídos sintéticos (título + motivo da IA) no `possibleTrashMap`, então lotes futuros parecidos ganham "possível lixo" só pelo texto. Conta só lotes capturados na janela (pregão grande parcialmente capturado pode parecer pequeno); lote que falha 2× seguidas (`ai_vinyl_failures`) sai da fila por uns dias; o selo da IA não tem o "✕" do possível lixo (não polui a denylist de palavras). Ainda sem botão "isto é vinil" para corrigir um veredicto errado.
- **Identificação simples — `lot_ident`** (isolada da avaliação, **sem gate de modo**): passada
  **barata** que preenche só artista/álbum/ano em **toda a base**. Tabela `lot_ident` (`id`,
  `title_hash`, `album`, `year`, `confidence`, `source`, `model`). `buildIdentUserPrompt`/
  `parseIdentObject`; `selectLotsToIdentify` (passada por título), `selectLotsToReident` (baixa
  confiança + tem imagem → **escala para a capa**). Persistência `lot-ident.server.ts`; estado
  próprio `app_state.ai_ident_batch`. **Discogs usa o álbum mesclado** `lot_ai` (preferido) +
  `lot_ident`.
- **Tracklist — `lot_ai.tracklist` (jsonb `[{side, title, fame}]`), v0.124.0:** faixas e ordem vêm
  do **Discogs** (`GET /releases/{id}` → `fetchDiscogsTracklist` em `discogs.server.ts`, que acha o
  release com o mesmo `findRelease` do `fetchMarket` ou usa o `release_id` já casado em
  `lot_market`; `parseDiscogsTracklist` em `tracklist.ts`: ignora `heading`, expande `index`/
  `sub_tracks`, lado pela `position` "A1"→A). A IA **só classifica a fama** — régua = fama da música para o público geral, não posição/lado (v0.187.4) — (`alta`/`media`/`baixa`
  → verde/amarelo/vermelho) e **não precisa rodar junto**: duas etapas independentes em
  `tracklist-step.server.ts` — `step=tracklist` (Discogs, sem IA; exige `DISCOGS_TOKEN`; lotes com
  `day_key >=` hoje, `lot_ai.album` e `tracklist` NULL; `[]` = Discogs não achou, nunca cai para
  faixas da IA) grava com `fame: null`; `step=fame` (IA, `buildFamePrompt`/`parseFameText`, uma
  consulta por álbum, só nas listas com `fame` null — `needsFame`) preenche a fama quando a IA é
  acionada (ambos no `refresh.yml`). Faixa sem fama aparece com bolinha cinza no `TracklistHover`.
  A avaliação completa **não pede mais tracklist** (`maxTokens` 1200→600) e `upsertLotAi` não zera
  a existente. **Migração única REMOVIDA (v0.150.1):** as tracklists antigas (geradas pela IA, erradas) eram zeradas
  uma vez, mas o marcador (`app_state.tracklist_discogs_migrated`, valor booleano) nunca era gravado — o jsonb
  não aceita boolean no `unsafe` do postgres.js — e o zeramento rodava a CADA chamada de `step=tracklist`,
  apagando as tracklists de `lot_ai` e da Coleção (sintoma: `remaining` fixo em 254 com `updated: 20`).
  Atenção: ao gravar primitivos em `app_state.value`, use objeto/array/string, nunca boolean/number puro.
  **Refresh manual** (botão "atualizar" no topo da visão das faixas — hover do card e aba Faixas do
  mobile; `refreshLotTracklistFn` → `refreshLotTracklist`): re-puxa as faixas do Discogs (ignora o
  gravado) e só depois força a fama pela IA; preserva a fama de faixas de mesmo título se a IA faltar/
  falhar; na Coleção, o mesmo botão reexecuta `fetchCollectionTracklist`. Independe do `ai_mode`.
  **Reavaliar um lote** (`reevaluateLot`: ✨ do lote sem nota, "refazer consulta", ícone da Análise) também roda `refreshLotTracklist` depois da nota (best-effort, só com `DISCOGS_TOKEN` e álbum identificado) — o lote sai com nota, faixas e fama.
  **Clique no ícone sem tracklist** (`TracklistHover` com `lotId`) dispara esse mesmo refresh (v0.127.0); sem linha em `lot_ai` com álbum dá erro explicando. **Medley**: item `index` do Discogs vira a faixa-mãe + partes com `sub: true` (lado herdado); posições planas "A2.1"/"A9.3" (sem mãe com título) ganham uma mãe sintética "Medley" — indentadas com ↳ na UI. Teto de 80 faixas. Listas já gravadas só mudam com o botão "atualizar".
  Normalização/agrupamento puros em `tracklist.ts`; UI em `tracklist-hover.tsx`/`tracklist-refresh.ts`.
  **Sob demanda (v0.146.0):** o navegador NÃO recebe as faixas na lista de avaliações — `getLotAi` (`getAllLotAiClient`) manda só `hasTracklist`; as faixas vêm de `getLotTracklist(id)` (`useLotTracklist`, chave `queryKeys.lotTracklist(id)`) quando o ícone é tocado/passado o mouse ou a aba "Faixas" abre. Quem grava faixas (refresh, `reevaluateLot`) atualiza as duas chaves do cache. Mapeamento `lot_ai` → `LotAi` da UI: `toLotAi` (`lot-score.ts`).
- **Fama por reproduções reais (0.187.5):** `rateFameDetailed` (`tracklist-step.server.ts`) tenta primeiro o ranking do artista no **ListenBrainz** (`getArtistRanking`: artista achado no MusicBrainz, `top-recordings-for-artist`, exige `LISTENBRAINZ_TOKEN`; cache em memória 7 dias, falha 1 h). `buildRanking` soma gravações da mesma música (`normTitle`), exige ≥10 músicas e ≥500 reproduções na topo; `fameFromRank`: verde até 8% das músicas (teto 40), amarelo até 30% (teto 150). Faixa fora do ranking (ex.: medley, nome diferente) e artista sem dado caem na IA; ranking completo dispensa a IA. Sem token = comportamento anterior.
- **Lote sem nota (v0.112.0):** o `LotCard` mostra `EvaluateCornerButton` (✨, onde ficaria o selo) que chama `reevaluateLot`; resposta ilegível da IA conta como `failed` em `evalLotsSync` e o toast de `analyzeOnDemand` distingue escopo vazio (login) de "tudo já avaliado".
- **Modo automático — chave `ai_mode`** (`getAiMode`/`setAiMode`): `"off" | "all" | "watched"`,
  **padrão `"watched"`** (econômico). No `step=aieval`: `off` não coleta/submete; `all` = todos
  os lotes; `watched` = só lotes vigiados ∪ com lance (ids de `listWatchedFromSite` +
  `listMyBidsFromSite`) ∪ lotes "de olho"/sacola (v0.208.0, só os que já estão na varredura).
- **IA própria dos vigiados (v0.208.0):** `app_state.ai_provider_watched` (`getAiProviderWatched`/`setAiProviderWatched`; `null` = segue `ai_provider`; só o PROVEDOR — o modelo de cada um segue o global). Vale para o grupo "acompanhados" = vigiados ∪ lances ∪ lotes "de olho" (`computeLookout(false,false)`: `upcoming` + `bag`/sacola). `step=aieval` trata UM grupo por chamada: primeiro os acompanhados (provedor `resolveWatchedAiProvider`), depois, só no modo `all`, o resto (provedor padrão); `done` só quando os dois acabam. Também usam a IA dos vigiados o botão "Analisar vigiados" (`analyzeWatchedDay`, e `analyzeOnDemand` com `watched`) e a reavaliação por subida de preço. UI: `AiWatchedProviderSelect` na aba «Modelo e modo». Motivo: o Groq grátis (~200K tokens/dia) não comporta analisar tudo; dá para deixar o Groq nos vigiados e um provedor pago/em lote no resto.
- **Vigiados fora da varredura:** lotes de `listWatchedFromSite`/`listMyBidsFromSite` ausentes de `scrapeVinylLots` entram como candidatos no `step=aieval` e no botão "Analisar vigiados" (`analyzeOnDemand({watched:true})`), senão nunca teriam `lot_ai`. Como `lot_ai` tem FK para `lots(id)` e esses lotes não estão em `lots`, `upsertLotAi` cria a linha antes via `ensureAccountLotStubs` (dados das listas da conta; `day_key` da data do leilão) — antes a nota era descartada em silêncio pelo guard de órfãos (v0.140.1; `pruneOutOfWindow` poda só o passado, v0.140.2, senão apagaria esse lote futuro e a nota junto). Mesmo tratamento em `lot_ident`/`lot_market`/`lot_condition` (`resolveLotIdsWithAccount`, v0.140.3).
- **Análise sob demanda** (síncrona): `evalLotsSync(lots, provider)` usa `runText`
  (concorrência 4, com failover) — não a Batches. Server fn
  `analyzeOnDemand({day, house?, max, provider?})` avalia só os não avaliados (até `max`=25) e
  devolve `{evaluated, remaining, served, switched}` para o cliente repetir em laço. Roda **em
  qualquer modo**, inclusive com a IA desligada. UI: botões "Analisar dia" / "Analisar" (casa)
  perguntam o provedor antes; `Select` de modo + `Select` de provedor no header.
- **`matchesInterests` é da UI, NÃO da IA:** `buildInterestMatcher` (`ai-score-utils.ts`) casa
  a lista `app_state.user_interests` com o título via `normalizeForMatch` (determinístico,
  não gasta tokens); destaca com ⭐.
- **Nota acompanha o preço — `lot_ai.eval_price` (v0.88.0):** a nota mistura raridade +
  OPORTUNIDADE, então uma nota dada com o lote a R$ 5 ficava otimista depois que os lances o
  levavam a R$ 100. `eval_price` guarda o preço usado na avaliação (sync: `parsePrice(lot.price)`;
  Batches: `prices` gravado junto dos `hashes` em `app_state.ai_batch`). `priceRoseSinceEval`
  (`ai-reprice.ts`, client-safe): reavalia quando o preço atual ≥ `eval_price` × 1,2 **e** subiu
  ≥ R$ 10 (`eval_price` null = avaliação antiga → reavalia 1× se houver preço). Só para
  VIGIADOS + LANCES, por dois caminhos: (1) **cron `step=aieval`** — `selectLotsToEvaluate(...,
  repriceIds)` com os ids de vigiados ∪ lances (lidos agora em qualquer modo, não só "watched");
  (2) **cliente** (`index.tsx`, efeito após o `lot-details`) — com o valor AO VIVO do `peca.asp`
  (o cron defasa e perde o lote quando o pregão entra ao vivo), manda os lotes que subiram para
  a server fn `repriceLotAi` (≤10 por chamada; o servidor RECONFERE contra `eval_price`, só
  reavalia lote que já tem avaliação, respeita o modo "off") e grava as linhas no cache
  `["lot-ai"]`. Cada `id|preço` é tentado 1× por sessão; pregões de dias passados são ignorados.
  O painel da nota mostra "Avaliado a: R$ X".
- **Refazer consulta por lote (v0.60.0):** botão "refazer consulta" no painel de detalhes da
  nota (`ScoreDetails`, aberto ao passar o mouse/focar o selo — `ScoreCorner` nos cards,
  `ScoreBadge` nas tabelas da Análise). Server fn `reevaluateLot({id, title, price, house,
image})` chama `evalLotsSync` **direto** (ignora o cache por `title_hash` — é justamente
  para reavaliar com base em informação nova do lote, ex.: imagem trocada) e faz
  `upsertLotAi([row])`. Provedor: o PADRÃO do usuário (`resolveAiProvider`/`getAiProvider`).
  **Menu de opções (v0.173.0; v0.174.0: o "refazer consulta" saiu do painel flutuante da nota e virou o botão ↻ `ReevaluateIconButton` na fileira de ações de TODO card de lote — `LotCard`, folha do celular e linhas da Análise):** os botões (✨ do card sem nota, ↻ do card/linha)
  abrem `AiReprocessPopover` (`ai-reprocess-menu.tsx`, o MESMO menu do reprocesso da Coleção): 1 · capa
  (`mode:"image"`, desabilitada sem imagem), 2 · só o título (`mode:"text"` → `evalLotsSync` zera a imagem),
  3 · dica livre (`hint` ≤600, prioridade máxima no prompt via `buildUserPrompt`; vale só para aquela nota,
  não é persistida nem entra no `title_hash`).
  **Buscar faixas (v0.173.0):** nunca abre a câmera direto — `DiscCodeScannerDialog` com `askBeforeCamera`
  (Coleção e lotes, via `useLotTracklistRefresh`) pergunta "Abrir a câmera" ou "Buscar só pelo nome"; nos
  lotes o código lido vai em `refreshLotTracklistFn({id, code})` e escolhe o release do Discogs.
  Self-contained em `ai-score.tsx` (`ReevaluateButton`): `useMutation` grava a linha devolvida
  direto no cache `["lot-ai"]` (mesmo padrão da edição de tags) — sem invalidar/reler tudo, o
  card/linha atualizam sozinhos. Só aparece quando o chamador passa o prop `lot` (dados
  mínimos do lote); `CardLot.id` é opcional só por cautela de tipo (todo lote real tem id).

### Análise profunda dos vigiados (v0.204.0)

Botão **"Analisar vigiados"** (aba Vigiados, ao lado de "Abrir todas"): abre `WatchedDeepDialog` e analisa
**só o dia selecionado** (vigiados + lances, sem vendidos; desabilitado em "Todos"/"Dias Futuros" — nunca roda
tudo de uma vez). Antes o botão chamava `analyzeOnDemand({watched:true})` (nota simples, todos os vigiados);
esse caminho do servidor continua existindo mas a tela não o usa mais.

- **Escopo/limites:** só este fluxo usa o modo profundo; cron (`aieval`), botões do dia/casa e do card seguem com o
  prompt simples (`SYSTEM_PROMPT`/`USER_INSTRUCTIONS`, hash inalterado — nenhum lote é reavaliado por causa disto).
- **Servidor:** `analyzeWatchedDay` (`ai.functions.ts`, 12 lotes por chamada; o cliente repete em laço) busca o
  texto **completo** de cada lote no catálogo da casa (`fetchCatalogData`, `DESCRICAO`, até 6000 caracteres no
  prompt) e roda `evalLotsSync(..., {deep})` com `buildDeepRequest` (`ai-eval.server.ts`): `SYSTEM_PROMPT` +
  `DEEP_SYSTEM_EXTRA` (nota = raridade + oportunidade + sinergia com a coleção + estado; **texto prevalece sobre a
  imagem** no estado; imagem ajuda a identificar). Fila: lotes sem `lot_ai.deep` ou com `priceRoseSinceEval`; "refazer" ignora o filtro.
- **Preço avaliado** (`deepPriceFor`, `ai-deep.ts`): lance meu **ganhando** = valor atual; só vigiado ou lance **superado** = **próximo lance**.
  Fica em `lot_ai.eval_price` (e em `deep.preco`).
- **Dados:** coluna `lot_ai.deep` (jsonb, `DeepAnalysis`): `descricao` (2–4 frases do álbum), `estado` (disco/capa/encarte/defeitos/inclui/base),
  `sinergia`, `analytics` (preço × vendas passadas/Discogs), `preco`, `at`. Aparece no painel da nota (`ScoreDetails`/`DeepBlock`).
  `upsertLotAi` só grava `deep` quando vem preenchido (a avaliação comum não o apaga).
- **Selo "nota desatualizada":** `deepIsStale` (lote com `deep` + `priceRoseSinceEval`): anel âmbar e "!" no selo e aviso no painel.
  O reprice automático (cliente e `repriceLotAi`) **pula** lotes com `deep` — só o botão os refaz.
- **Andamento e erros (v0.205.0):** o progresso (`feitos/total`) vive num store de módulo (`deep-progress.ts`) e aparece no rodapé
  (`DeepProgressBar`; pílula acima da barra inferior no celular) em qualquer tela. Ao terminar fica o resumo; falhas viram
  "Ver erros" (lote + motivo; falha de chamada inteira marca o bloco todo) até fechar no X.

### Custo de referência

- **Custo Gemini (referência):** `gemini-flash-latest` ≈ US$0,75/US$3,75 por 1M tok in/out (mais
  barato que o Haiku 4.5); o alias `-latest` acompanha o Flash mais novo — para fixar, usar
  `GEMINI_MODEL`.

### Revisão de código da IA (v0.143.1)

- **Erros do Discogs** (`discogs.server.ts`): `discogsGet` conta falhas transitórias; `fetchMarket` e
  `fetchSuggestionMap` lançam `DiscogsTransientError` quando houve alguma e o cron NÃO grava (404 é
  "não existe" e continua gravando `matched=false`). `step=market` grava lote a lote.
- **`lot_condition.title_hash`** = `titleHash.c<CONDITION_PARSER_VERSION>.<impressão das regras>`
  (`lot-condition.server.ts`). Mudou `grading.ts`/`condition-text.ts` de forma que o resultado muda?
  Suba `CONDITION_PARSER_VERSION`. Editar regras no painel muda a impressão sozinho.
- **Capa para o Gemini** (`isSafeImageUrl`): só http(s) público; recusa localhost, nomes sem ponto
  (serviços do Docker), `.local`/`.internal`, IPv6 literal e 10/8, 127/8, 169.254/16, 172.16/12,
  192.168/16.
- **Batch preso:** `aieval` abandona o batch pendente com mais de 48h se a coleta lançar erro.

### Confiabilidade da fila (v0.168.0)

- **Falhas por lote (`ai-failures.ts`/`.server.ts`, `app_state.ai_eval_failures`/`ai_ident_failures`):** resposta ilegível, batch com `errored/expired` ou erro do provedor soma uma falha por lote (zera se o título/prompt muda). Com 2 falhas seguidas o lote sai da fila AUTOMÁTICA por 3 dias (`MAX_ATTEMPTS`, `RETRY_AFTER_MS`); a análise sob demanda ainda tenta. Antes, os primeiros 25 que falhavam sempre seguravam o resto da fila e eram pagos de novo a cada chamada. O `collect*Batch` devolve `failed` e loga.
- **Resposta sem nota** (`parseEvalObject`) é falha: score finito + um campo útil são obrigatórios (`""` não vira 0). Ano de identificação no futuro (além do ano que vem) vira `null`.
- **Contexto no hash:** `evalHash(title, contextOk, mask)` ganha `.c<letras>` (`e` estado, `m` mercado, `v` vendas) e `evalHashCurrent` reavalia o lote quando um bloco que faltava chegou (`loadContextMasks` lê só `lot_condition`/`lot_market` em cache; vendas não disparam).
- **Álbum:** `upsertLotAi` grava o álbum da identificação quando ela tem confiança "alta" (`album-pick.ts`); um palpite da avaliação não a sobrepõe.
- **Trava por step (`cron-lock.server.ts`):** `aieval`, `aiident`, `reident`, `sales`, `market`, `condition`, `tracklist`, `fame` rodam sob `pg_try_advisory_xact_lock`; uma 2ª chamada simultânea (retry do curl, "Atualizar tudo", outro deploy) responde `{done:true, busy:true}` e encerra o laço. Teste: `tools/local-tests/cron-lock.ts`.
- **Estado por IA (`lot-condition.server.ts`):** se a IA falha para TODOS os candidatos da rodada, as linhas não são gravadas como `indefinido` (voltam na próxima execução) e o laço encerra.

### Timeouts (v0.166.0)

Chamadas síncronas à IA têm teto de 60 s (`AI_CALL_TIMEOUT_MS` em `ai-provider.server.ts`): `AbortSignal.timeout` no `fetch` do Gemini (o estouro é "transitório" → retry e failover) e `timeout` por requisição no SDK da Anthropic. A temperatura da Claude segue a padrão do SDK (o Gemini usa 0,2); fixá-la exige testar se o Haiku 5.5 aceita o parâmetro com `thinking` desligado.

### Ajustes da revisão (v0.143.2)

- **`evalHash`** = `titleHash.p<PROMPT_VERSION>.<impressão do texto do prompt>`. `PROMPT_VERSION` cobre a
  ESTRUTURA do contexto (`ai-context.ts`); o texto (`SYSTEM_PROMPT` + `USER_INSTRUCTIONS`) é coberto pela
  impressão, então editar o prompt reavalia a base (até 800 lotes por rodada) automaticamente.
- **`getAllLotAiLean`** (`lot-ai.server.ts`): leitura sem `tracklist`, para o cron e rotinas internas.
  A tracklist só é lida onde importa (cliente `getLotAi`, `reevaluateLot`, `repriceLotAi`).
- **`marketBasis`**: `m2:` + hash do álbum (ou título) normalizado, sem ano nem parênteses. Linhas com o
  formato antigo continuam válidas (`selectLotsForMarket` aceita os dois).
- **`step=condition`**: lote que passou do teto de IA do round (`AI_CONDITION_CAP`) NÃO é gravado, volta
  na próxima chamada (o laço do cron continua enquanto houver adiados).
