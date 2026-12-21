# Scraping do LeilõesBR, catálogo, nº do lote, casas verificadas e cron

> Parte das notas de desenvolvimento — índice em `docs/notas-desenvolvimento.md`.
> Atualize esta página ao mudar a mecânica desta área.

## Scraping do LeilõesBR

- **Varredura geral é PÚBLICA** (sem login) via `publicFetch` — evita o 500 que o site dá
  logado sob carga. Categoria fixada por `tp=|446973636F732064652056696E696C|` (hex de "Discos de
  Vinil" — o site renomeou de "Disco de vinil" em 2026-10; o `tp=` antigo devolve "Nenhum", 0 lotes,
  sem erro: **se a varredura "zerar", confira o nome da categoria na lista `tipo…` da listagem**)
  → **todo lote já é vinil**; não exigir palavra-chave no título, só descartar CD/DVD/LD (Laser Disc)/K7
  (`looksNonVinyl`, em `vinyl-parse.ts`). HQ/gibi/quadrinhos sem sinal forte de vinil também são descartados (0.197.1).
- **Login (`authFetch`)** só para a **conta**: env `LEILOESBR_EMAIL` / `LEILOESBR_SENHA`.
  - **Vigias** (lê até `MAX_ACCOUNT_PAGES`=100 páginas): `conta_site.asp?l=8` → `listWatchedFromSite` (cards `.oc-item`,
    `data-watch="idPeca,email,idLeilao,base"`, preço em `<b class="pb-1">`).
  - **Meus lances**: `conta_site.asp?l=4` → `listMyBidsFromSite` (mesmos `.oc-item`; **meu
    lance** em `.product-price b.pb-1`; **status** na classe/ícone `lstatus`:
    `Coberto`/`Vencendo`/`Vencedor`/`Coberto e Vendido`/`Não vendido`).
  - **Toggle vigia**: `POST vigiar_peca.asp` (`idpeca/idcliente/idleilao/base`, resposta `+`/`-`). É um
    **toggle**: POST nunca é repetido às cegas (`fetchAttempts`: 1 tentativa; GET segue com 3). Em falha
    ambígua `toggleWatchWith` (`leiloesbr-watch.server.ts`) lê o estado real da conta e só alterna de
    novo se for diferente do desejado (máx. 2 POSTs).
- **⚠️ Limite de taxa da listagem (v0.85.2):** a partir da 3ª requisição seguida a
  `busca_andamento.asp` responde **HTTP 200 com corpo VAZIO** (0 bytes) — não lança erro. Toda
  busca da listagem (`fetchPage`/`fetchPageSearch`) passa por `listingFetch`
  (`leiloesbr-scrape.server.ts`): fila única por processo, **1s** de intervalo mínimo entre
  requisições (0,8s e 2s testados OK em produção) e nova tentativa com espera de 4s/8s quando o
  corpo vier vazio. Com isso cada página custa ~3-4s: `chunk`/`galleryscan` têm orçamento de
  tempo (`CHUNK_BUDGET_MS` = 75s, abaixo dos 120s do `curl` do cron) e devolvem o cursor
  (`nextPage`/`nextOffset`) a partir do que foi de fato processado. **Ordem da listagem**
  (medida): página 1 = dia mais distante, última página = hoje. `galleryscan` para uma galeria
  depois de 2 páginas seguidas inteiras além da janela.
- Diagnóstico por página: `step=pagedebug&pages=1,2,last[&ga=][&tp=none][&cookie=1][&delayMs=]`
  (status HTTP, tamanho, cards, dias, casas, trecho do corpo), via `debug-cron.yml`. Ferramentas de diagnóstico (`findLot*`, `debugListingPages`) ficam em
  `leiloesbr-debug.server.ts`.
- **`fetchWithRetry`** (`leiloesbr-auth.server.ts`) falha de imediato em 404/403 (via
  `LeiloesBrHttpError`) e faz backoff só para 5xx/rede/timeout.
- **Sessão logada é POR ORIGEM** (`getSessionCookieFor(origin)`): `leiloesbr.com.br` para
  conta/vigias/lances e o **domínio de cada casa** para o pregão presencial (mesma plataforma,
  mesmo `login.asp`, mas cada domínio tem seu próprio `ASPSESSIONID`). `getSessionCookie()` é o
  atalho para `BASE_URL`.

## Endpoints de catálogo/peça — fonte de verdade (PRIORIDADE nas consultas)

⚠️ **Toda consulta de dados de um lote (nº, estado da venda, próximo lance, demanda, taxa…)
deve preferir estes dois endpoints** — são os que a própria LeilõesBR usa para renderizar as
telas, então os campos batem exatamente com o que o site mostra. Chutar marcador de TEXTO
LIVRE no HTML (ex.: procurar a palavra "vendido" solta) já causou bug real nesta base (tarja
"Vendido" não batendo com o site — ver "Histórico de versões" v0.51.0-3) — **não repetir**.

- **Catálogo do leilão inteiro** (`leiloesbr-catalog.server.ts`, `fetchCatalogData`):
  1. **Template novo (JSON, preferido)** — `fetchCatalogJson`:
     `<domínio>/templates/catalogo/asp/catalogocontentload.asp?leilao=<idLeilao>&pesquisa=&irpara=&Dia=&Tipo=<tipo>&artista=&Srt=0&Temtotal=1&pag=<n>&remote=1&limit=30&_=<timestamp>`
     — paginado (`pag`, `limit=30`, até 80 páginas), array `PECAS` (ou embrulhado, ver
     `extractPecas`) com um objeto por lote: `ID`, `LOTE`, `VALOR_VENDA` (valor REAL de venda,
     mesmo quando `VALOR_VALUE` vem escondido/"--"), `DESCRICAO`/`MINI_DESCRICAO`, `PECA`
     (título curado), `MOSTRABTN_CLASS` (`'is-vendido'` | `'is-naovendido'` — **o campo que diz
     se vendeu**), `VISITAS`, `QTDLANCE`, `TAXA_LEILOEIRO`, `VALOR_CONTRATADO`. `Tipo=129`
     filtra só "Disco de Vinil" quando a casa etiqueta (pré-filtro; vazio → tenta `Tipo=""`,
     catálogo completo).
  2. **Fallback: template antigo (HTML)** — `fetchCatalogHtml`/`parseCatalogData`:
     `<domínio>/catalogo.asp?Num=<idLeilao>[&pag=<n>]`, paginado, parser por regex no HTML
     (`SALE_VALUE_RE`/`SOLD_MARKER_RE`/`UNSOLD_RE`, calibrados no catálogo real do **Discos
     Esquecidos** — outras casas podem exigir ajuste). Só usar quando o JSON não vier (`JSON.parse`
     falha → casa não usa o template novo).
  - **1 requisição por LEILÃO** (paginada) — nunca por lote. Usado por: `fetchLoteMap` (nº do
    lote), `lot-sales.server.ts` (histórico de vendas/Vinil Analytics), `unsold-lots.server.ts`
    (v0.89.0 — lotes SEM lance, o inverso do filtro de vendas: mesma fonte, sob DEMANDA do
    usuário pela visão "Sem lance" de hoje (v0.156.0; casa ao vivo = só lotes já passados; "sem lance" = `isUnsoldCatalogLot`, não só `!sold`, v0.185.2), não pelo cron; cache em memória de 5 min evita bater o
    catálogo de novo ao abrir/fechar a lista na mesma sessão — ver `docs/areas/ui-pregao-ao-vivo.md`).
- **Demanda (`VISITAS`/`QTDLANCE`) fresca (v0.196.0):** `lot_condition.views/bids` eram gravados só quando o lote entrava na fila de estado (`enrichConditions`), e nunca relidos. Agora `refreshDemand` (`lot-demand.server.ts`, step `demand`, workflow `refresh-demand.yml` a cada ~30 min, 08h–23h30 BRT) pega os lotes de hoje e amanhã com `demand_at` > 15 min (ou nulo), agrupa por leilão, lê o catálogo e faz UPDATE só de `views`/`bids`/`demand_at`. Leilões de leitura mais velha primeiro (`pickDemandAuctions`, puro); casa que falha (403) só é pulada; catálogo em HTML antigo (sem os campos) não sobrescreve. Na home, os vigiados+lances (`lot-details`, `peca.asp`) têm `refetchInterval` de 5 min quando algum lote do bloco é "quente" (`isHotLot`: pregão hoje começando em até 2 h ou há < 1 h) e o `bids` ao vivo substitui o do catálogo em `demandFor`. Limite conhecido: casas sem `QTDLANCE` no catálogo (ex.: RT Leilões) seguem sem o número de lances (aparece "—").
- **Peça individual** (`leiloesbr-lot-details.server.ts`, `fetchLotDetails`/`fetchOne`):
  `<domínio>/peca.asp?id=<idPeca>` (ou `?ID=`, mesma página) — HTML com um JSON `loadData`
  embutido que traz os **MESMOS campos do catálogo, só que para ESSE lote**: `NOVO_VALOR`
  (próximo lance mínimo, só em lote ABERTO), `MOSTRABTN_CLASS`, `VALOR_VENDA` (status/valor da
  venda, quando o leilão já terminou). Extração por **regex pontual no campo**
  (`"CAMPO":"valor"`), não por texto livre — mesma técnica pros três campos. **1 requisição por
  LOTE** — só para conjuntos pequenos (vigiados + lances, nunca a listagem inteira).

## Nº do lote (detalhe crítico)

- **A listagem geral NÃO traz o nº do lote** — ele só existe no **catálogo da casa**. O link
  de cada lote embute tudo: `abre_catalogo.asp?t=1|<domínio>|<idLeilao>|<idPeca>` →
  `parseAuctionRef` extrai `{domain, idLeilao}` (cada casa usa a própria URL, automaticamente).
- `fetchLoteMap(domain, idLeilao)` busca **`<domínio>/catalogo.asp?Num=<idLeilao>`** (público)
  e cruza `idPeca → nº do lote`. **1 requisição por leilão**, não por lote.
- **Parser por posição** (`parseCatalogLotes`, em `leiloesbr-catalog.server.ts`): NÃO depende
  da classe do container. Para cada `peca.asp?ID=<idPeca>`, pega o `Lote: <n>` (bloco
  `LoteProd`) até a próxima `peca.asp`.
- **Casas fora da plataforma LeilõesBR** (ex.: `abreucolecionismo`) renderizam o catálogo via
  JS → `peca.asp` não vem no HTML → **não rendem número** por esse caminho. Continuam cobertas
  pelo **overlay**: vigias (`l=8`) e lances (`l=4`) trazem o `lote`, sobreposto por `idPeca`
  (mapa `loteById`).
- Diagnóstico: `GET /api/cron?step=catdebug` (sonda os catálogos das casas sem número).

- **`isVinylTitle` e a ficha de disco (v0.127.1):** além de LP/vinil/disco, o título passa quando traz
  a ficha "Capa: X / Mídia: Y" (ou "Fabricação: … | Ano: …") — casas como Disco de Vinil listam
  "Álbum | Fabricação | Ano | Capa | Mídia" sem a palavra vinil (`RECORD_SPEC_RE`).
  Na UI, `splitRecordSpec` mostra só o nome no card e deixa a ficha no tooltip (título guardado inteiro).

- **`galleryscan` em duas passadas por galeria (v0.128.1):** (1) COM `tp=` da categoria vinil
  travado + `looksNonVinyl` (permissivo, igual ao filtro do site — traz casas generalistas cujos
  títulos não citam LP/vinil/disco); (2) SEM `tp=` + `isVinylTitle` (estrito — itens que a casa
  vende como disco mas a LeilõesBR não categoriza). Achado: no dia 13 o banco tinha 0 lotes de
  Alberto Lopes (246 no site), Das Antigas (359) e Charisma, e 1 da Abreu (90). `isVinylTitle`
  também aceita a ficha "Álbum: … | Código: …" (CD/LD seguem fora).

## Categoria "Música" (v0.152.0)

- Casas como **Ana Mello**, Catálogo Amigo, Antig e Antiguidade Nacional não têm LP em "Discos de
  Vinil": põem os LPs em **"Música"** (`tp=|4DFA73696361|`, hex latin1 de "Música"), misturados com
  CD/DVD/K7. Medido em 2026-10-19: Música = 1843 lotes em 43 casas, 413 com título de vinil
  (Ana Mello sozinha 153, nos dias 19–23/10).
- `galleryscan` agora usa a **união** das galerias de "Discos de Vinil" e de "Música"
  (`mergeGalleries`) e ganhou a passada **1b**: `tp=` Música + `isVinylTitle` (estrito, pois ali CD/K7/DVD
  vêm juntos). A passada de Música só roda para casa que está na lista de Música
  (v0.152.2 — antes rodava em todas e comia o orçamento de 75 s/chamada de casas grandes como a Abreu,
  cortando a passada 2). Casa que só está na lista de Música roda **só** essa passada (a passada 2,
  sem `tp`, varreria o acervo inteiro à toa).
- A varredura geral (`chunk`) segue só em "Discos de Vinil"; Música entra pelo `galleryscan`.

## Categoria "Colecionismo" (v0.185.4)

- Casas como o **Acervo do Garimpeiro** (galeria `ga=1185`, domínio `acervodogarimpeiro.com.br`; leilão 66561 com
  496+ LPs medido em 2026-10-29) cadastram os discos em **"Colecionismo"** (`tp=|436F6C6563696F6E69736D6F|`), fora das
  listas de galerias de "Discos de Vinil" e "Música" — por isso nenhuma varredura os via (sem `tp=`, `ga=1185` devolve os
  lotes; com Vinil/Música/Outros, 0). O catálogo da própria casa responde 403 ao IP do ambiente: diagnosticar sempre pela listagem da LeilõesBR.
- Colecionismo é geral (158 casas, 98 fora das listas de vinil): em vez de varrer galeria por galeria, o `galleryscan`
  acrescenta ao fim da fila duas **galerias virtuais** (`busca:vinil`, `busca:disco`; `COLLECTIBLES_QUERIES`) que fazem
  busca textual (`pesquisa=`) dentro da categoria e aceitam só `isVinylTitle` (estrito). ~6 páginas, ~33s. Cursor e
  orçamento de tempo iguais aos das casas; vale para o cron e para o "Atualizar tudo". Uma casa de Colecionismo cujos
  títulos não citem vinil/disco continua de fora (aí o caminho é a passada por galeria).
- Dia na listagem: o leilão 66561 aparece só no dia 30/10 (a listagem traz uma data por leilão), embora a casa diga
  "hoje e amanhã" (pendência aberta: `docs/pendencias.md`, "Leilão que dura mais de um dia só aparece em um dia").

## Regra: nunca bloquear casa (v0.112.1)

- **Nenhuma casa é bloqueada ou tratada à parte** — vale para todas. Casas generalistas podem ter
  pregões só de discos no dia a dia; item esporádico fora de categoria se resolve por título
  (`looksNonVinyl`/`isVinylTitle`, em `vinyl-parse.ts`) ou pela exclusão manual de lote
  (`exclusao-de-lotes.md`), nunca escondendo a casa. (O antigo `BLOCKED_HOUSES` da v0.73.5, que
  derrubava a "Alberto Lopes - Leiloeiro Público" inteira, foi removido.)

## Casas verificadas

- "Marcar casa como verificada" (chave `${dia}|${casa}`) **PERSISTE no servidor**: `app_state`
  chave `verified_houses` (array global). `getVerifiedHouses`/`setVerifiedHouses`. **Marcar
  também FECHA a casa** (`toggleVerified` remove de `openHouses`) e migra para "Já verificadas". No rodapé da casa expandida há também o botão "Verificada" (v0.187.6),
  ao lado de "Fechar <casa>": marca e fecha; a barra segue fechando sem marcar.
- **localStorage vira só cache** (pinta a tela na hora); fonte da verdade é o servidor. No 1º
  load há **migração única** localStorage → servidor. (Antes ficava só no localStorage → sumia
  ao trocar de navegador/dispositivo ou usar a URL de preview, de origem diferente.)

### Ordem das casas e abrir/fechar seções (v0.74.0)

- **Ordenação uniforme das casas** (grade principal, Vigiados do dia, Vigiados geral, Lances
  do dia, Lances geral): sempre por **horário do leilão** e, no empate (sem horário ou mesmo
  horário), **alfabética**. Antes a grade principal ordenava por nº de lotes (desc) e os
  vigiados/lances por nº de itens (desc) — trocado pelo horário, que é o que importa pra saber
  a ordem em que os leilões abrem no dia.
  - `timeMinutes(time)` (`grouping.ts`) converte "19:30h"/"9h"/"9:30" em minutos desde meia-noite
    (mesmo regex de `auctionStartMs` em `vinyl-parse.ts`); sem horário/ilegível vai pro fim
    (`+Infinity`), igual ao `loteNum`.
  - `groupByHouse` (grade principal) e `groupWatchedByHouse` (vigiados/lances) ordenam por
    `timeMinutes` e devolvem `time` no grupo.
  - **Lances não têm horário na origem** ("Meus lances" só traz a data do lance, não o horário
    do leilão) — `houseTimeByDayHouse` (`index.tsx`) casa `${dayKey}|casa` com o horário lido
    da varredura geral e dos vigiados, e `bidsWithHouseUrl` injeta esse horário em cada lance
    antes de agrupar (mesmo padrão do `houseUrlByName` já existente pra URL da casa).
- **Abrir/fechar por casa, com "Fechar todas"**: a grade principal já tinha
  `openHouses`/`toggleHouse` (casa começa FECHADA); ganhou um botão "Fechar todas" no início da
  lista (`closeAllHouses(day)`, remove as chaves `${dia}|casa` do set).
  - Vigiados do dia, Vigiados geral, Lances do dia e Lances geral **não tinham como recolher
    casa nenhuma** (sempre abertas) — ganharam o mesmo padrão, só que com o **padrão invertido**
    (casa começa ABERTA): `closedHouseSections`/`toggleHouseSection`/`closeAllHouseSections`
    (`index.tsx`), chave por tela (`watched-day|`, `bids-day|`, `watched|`, `bids|` +
    `${dia}|casa`) pra não colidir entre as 4 telas. `BidHouseSections`
    (`bid-house-sections.tsx`, usado por Lances do dia e Lances geral) ganhou as props opcionais
    `isHouseOpen`/`onToggleHouse`/`onCloseAll` — sem elas, continua sempre aberto (usado também
    por outras telas que não precisam do recolher).
- **Barra de chips das casas** (no header, acima da lista de dias — mostra cada casa da grade
  principal com contagem e ir direto pra seção) ganhou um botão de olho pra ocultar só ela,
  independente do "recolher topo" (`MobileTopToggle`/`barsHidden`) que já existia — estado local
  `housesBarHidden`, só no navegador (sem persistir). Chip é distinto do `openHouses` visto no
  item acima: continua controlando abrir/fechar cada seção, só a LISTA de chips some.

## Atualização em background (cron 3×/dia, v0.69.41)

- **Endpoint** `/api/cron` (tratado direto em `src/server.ts`, FORA das server functions → sem
  Supabase/CSRF), protegido pelo segredo **`CRON_TOKEN`** (header `x-cron-token`; o fallback
  `?token=` foi removido — vazava em logs; comparação em tempo constante, `tokensMatch`).
- **Agenda:** 4×/dia (BRT 00:05/06:05/12:05/18:05); falha → `refresh-retry.yml` reexecuta `--failed` 1×. `enrich` tem orçamento de 60s/chamada e 25s/leilão (`deadline` em `fetchCatalogData` → catálogo parcial; devolve `nextOffset` parcial) e, no workflow, bloco com falha é pulado (soft).
- **Steps:** `chunk` (varre bloco), `enrich` (nº de lote por `offset`), `aiident`
  (identificação IA), `aieval` (avaliação IA), `market` (Discogs), `condition` (estado
  pré-leilão), `sales` (captura de vendas), `reident` (reidentifica/padroniza o histórico de
  vendas pela IA), `cleannonvinyl` (limpeza retroativa de itens não-disco já capturados,
  `dryRun` por padrão — `&apply=1` apaga de fato; uso manual único, não entra no laço do
  `refresh.yml`), `salesdebug`/`catdebug` (diagnósticos).
- **Canário da varredura (v0.166.0):** o `refresh.yml` soma `scraped` dos blocos de `chunk`; zero em TODA a varredura derruba a run e avisa o healthchecks (site mudou: categoria renomeada, HTML novo — antes o cron seguia com 200 e o banco só envelhecia). `galleryscan` com zero lotes marca a run como falha ao final (`soft_failed`). `persistLots` grava com `keepIfEmpty: ["lote"]` (`COALESCE(NULLIF(novo,''), atual)`): a listagem geral não traz o nº do lote e uma varredura não o apaga mais.
- **GitHub Actions** `.github/workflows/refresh.yml`: `cron: "10 3,11,19 * * *"` (UTC = BRT
  00:10/08:10/16:10) + `workflow_dispatch`. Reduzido de 4x/dia (v0.60.0 e antes) para 2x/dia em
  v0.60.1 — a Fluid Active CPU da Vercel estava estourando a cota do plano Hobby (ver
  `docs/economia-migracao.md`) — e aumentado de volta para 3x/dia em v0.69.41 (já fora da
  Vercel, no VPS) pra reduzir o gap de descoberta entre execuções (ver Pendências: "Leilão de
  casa multi-dia sumia de um dia específico"). Varre em blocos até `nextPage:null`, enriquece
  por `offset` até `done:true`, depois laços curtos de `aiident` → `aieval` → `market`.
- O **"Atualizar tudo"** manual na UI continua (chunk + enrich por cursor), sem mudança.
- **Corrigido em v0.60.2:** os steps `aieval`, `aiident` e `market` baixavam `lot_ai`/
  `lot_ident`/o snapshot inteiro de `lots` a cada chamada do laço (mesmo padrão que causava o
  egress do `reident`, ver `docs/economia-fase-1-egress-e-cpu.md`). Em vez de uma RPC de
  anti-join (exigiria migration nova), a correção foi um **cache curto em memória (TTL 30s)**
  na própria instância de function: `scrapeVinylLots(false)` (`leiloesbr-scrape.server.ts`,
  `memCache`) e `getAllLotAiLean`/`getAllLotAiClient`/`getAllLotIdent` (`lot-ai.server.ts`/`lot-ident.server.ts`,
  `allCache`) devolvem o resultado já lido em vez de reconsultar o banco, dentro do TTL.
  Invalidado a cada escrita (`upsertLotAi`/`updateLotTags`/`upsertLotIdent`) para nunca servir
  algo mais velho que a última gravação **desta instância**. Como o laço do cron chama esses
  steps em sequência rápida (sem `sleep`, exceto `aieval`/`aiident` esperando batch), a mesma
  instância "quente" da Vercel tende a atender várias chamadas seguidas e reaproveitar o cache.
  Best-effort: se cair numa instância fria a cada chamada, funciona igual a antes (só sem o
  ganho). `getAllLotMarket` (`lot-market.server.ts`) **não** foi cacheado de propósito — o
  `market` grava nela a cada iteração e o próximo laço precisa ver essa escrita para não
  reprocessar os mesmos lotes.
  Mitigação complementar: laços do `refresh.yml` encolhidos (`aieval`/`aiident` 10→5,
  `market` 30→12).
- **v0.60.3:** mesma correção estendida a `condition` (`enrichConditions`, lia
  `lot_condition` inteira a cada chamada) e `sales` (`captureFinishedSales`, lia
  `seen_auctions` inteira — tabela **nunca podada**, cresce para sempre igual `lot_sales`
  antes do fix do `reident`). Cache TTL 30s em `getAllLotCondition` (invalidado por
  `upsertLotCondition`) e em `readSeenAuctions` (sem invalidação por escrita — quem grava
  `seen_auctions` é outro módulo, `recordAuctions`; tolerável, best-effort).

- **Retenção de `lots` (v0.92.0):** a poda não apaga mais dias passados até 10 dias atrás, nem futuros até +14; `step=chunk|enrich&ext=1` cobre +5..+14 (cron 02:00 BRT).
- **`step=lookoutnotify` (v0.107.0):** aviso push (ntfy.sh) de lotes novos que casam com um disco "De olho" — roda no `refresh.yml` depois de aiident/market e antes de `prune`, com `call_soft` (não reprova a run). No-op sem `NTFY_TOPIC`. Mecânica em `de-olho.md`.

- **O que é "Lote" (v0.182.0, `discBundleKind`):** só conjunto de verdade — `lote/kit com|de|contendo` com palavra de disco
  até 3 palavras adiante, quantidade ≥3 com a unidade no PLURAL (`3 compactos`, `cinco discos`), `diversos/vários` colado a
  disco ("150 discos diversos"; "vários artistas" é coletânea), `coleção de discos` no INÍCIO e `lote …` com disco até 4
  palavras adiante. "o/do/neste lote" é o próprio item (todo item do site é um "lote"); a lista de palavras-chave de SEO
  no fim do anúncio e a "Classificação técnica" são descartadas antes. Conjunto de ≥3 **compactos** sem a palavra
  lote/kit (`isCompactsBundle`) continua conjunto (sem Discogs/IA de álbum único), mas na tela vai para "Novelas,
  coletâneas e não classificados" (`extractArtist` e `effectiveArtist` devolvem ""). Calibrado com 3150 títulos reais
  (script de auditoria: buscar `busca_andamento.asp` em UTF-8 e comparar `isDiscBundle` antes/depois).
- **Markdown, " / " e atributos (v0.182.0):** `markdownHead` usa só o 1º trecho de títulos `**LP X**descrição…`/`# LP X…`; `/`
  separa campos ("LP ARTISTA / ÁLBUM / …"); `TRAILING_ATTRIBUTES` tira "Importado Japão/Raro/Reedição/Lacrado/Capa
  Ruim/Disco Lp Sem Teste" do fim do nome; `(2)` do Discogs sai do artista da ficha; frase que abre com conector
  ("E Compositor…", "De Jimmy Dorsey…") não é artista. O papel ("da cantora X") só vale na frase de abertura.
- **Títulos em PROSA e rótulos de formato/estado (v0.182.0):** `extractArtist` descarta, em loop, os prefixos de
  `PREFIX_PATTERNS` — formato ("de 12 polegadas", "33 rpm", "em formato LP"; `PROSE_FORMAT_HEADER`),
  adjetivos (autografado, lacrado, importado, raro…), "de lançamento de", "dois LPs:" (3+ já é lote) e a ficha
  de estado ("ÓTIMO ESTADO") — e ainda corta "em ótimo estado"/"mídia" do fim do candidato. O artista vem, em
  ordem: do papel com artigo (`ARTIST_ROLE_RE`: "da cantora/artista/grupo/banda X"; "Banda" maiúscula em título
  de caixa mista é parte do nome — "Banda Black Rio"), da frase em prosa (`extractProseArtist`: `"Y" de X`,
  `Y de X,`, possessivo `X's …`; só quando o cabeçalho de formato apareceu), de um nome do bundle em qualquer
  ponto, e por fim da heurística de separador. `isGenericArtist` cobre os rótulos soltos ("12 Polegadas",
  "33 Rpm", "Dois LPs", "Em Formato…", "Importado…", "Autografado"). **Sem separador** ("VINIL JEAN LUC PNTY
  CIVILIZED EVIL EM ÓTIMO ESTADO"): nome do bundle no início, também com UM erro de digitação
  (`matchKnownArtistAtStartFuzzy`: 2+ palavras e 8+ letras, 2 erros a partir de 14 letras → "Jean-Luc Ponty");
  sem nome conhecido e com 4+ palavras antes da ficha de estado devolve "" (não classificados → IA), nunca
  o título inteiro como "artista".
- **Cabeçalho de casa ≠ artista (v0.181.1):** depois dos prefixos (`álbum`, `lp`, `1 disco.`…), `extractArtist` descarta o cabeçalho "IMPORTADO <país>!/." (`IMPORTED_HEADER`) e a palavra de formato inicial (`FORMAT_WORD_PREFIX`: duplo/triplo/quádruplo). Com qualquer um dos dois o título segue o molde de casa "ÁLBUM - ARTISTA (ano). Selo X" (oposto de "ARTISTA - ÁLBUM"): o artista é o trecho depois do último " - " antes de "(ano)"/". Selo" (`ALBUM_DASH_ARTIST_RE`, "Vol. N" final removido); sem o molde só vale um nome do bundle (`matchKnownArtist`); senão "" (não classificados → `fillMissingArtists` com `known_artists` / IA), nunca o álbum nem "Duplo"/"Importado …". Lotes já gravados com o grupo antigo são regravados na próxima varredura.
- **Título-ficha com "Artista(s):" sem `|` (v0.185.0):** "Álbum: DE PÉ NO CHÃO | Código: 1030280 Artista(s): BETH CARVALHO" (sem `|` antes do rótulo, sem colchetes) fazia o NOME DO ÁLBUM virar artista. `STRUCTURED_ARTIST_FIELD_RE` aceita espaço como fronteira do rótulo e para o valor no próximo rótulo ("Ano:", "Estilo(s):"). `extractStructuredArtist` (exportada) vale também na LEITURA (`rowToLot` e Analytics) mesmo sobre um artista já gravado não-genérico, corrigindo lotes antigos sem re-varrer.
- **Chamariz de casa ≠ lote (v0.129.1):** `isDiscBundle` descarta antes da detecção "ALERTA RARIDADE", "lote especial/extra (de fechamento/encerramento)" e tudo após "Classificação técnica" (ficha de estado); `extractArtist` remove esses prefixos e trata "|" como separador.
- **"LP de X - Álbum" (v0.154.0):** o prefixo de tipo (`LP`/`Disco de Vinil`/…) também leva um "de/do/da" colado (`PREFIX_PATTERNS`); antes o artista saía "De Creedence Clearwater Revival" (Bruce Angeiras).

## Fila de galerias estável no `galleryscan` (v0.214.2)

- Sintoma (21/12/2026): o leilão 68055 do Acervo do Garimpeiro tinha 286 lotes na LeilõesBR e o app só 3 (os da conta). Log do `refresh.yml`: `total` da fila variou 16 → 39 → 31 entre chamadas da mesma rodada (a página de galerias às vezes vem incompleta); como o cursor é uma posição, as 6 primeiras casas da lista completa (Abreu, Acervo, Alberto Lopes, Baú do Gordo, BricaBraque, Bruce Angeiras) foram puladas.
- Correção: `galleryQueue` (em `leiloesbr-scrape.server.ts`) lê a lista 2× quando `offset` ≤ 0 (ou o cache vence, 3 h), une com o cache de até 12 h e ordena por código (`stableGalleryOrder`); as chamadas seguintes da rodada reaproveitam a mesma fila. As galerias virtuais de Colecionismo ficam no fim.
- Remédio imediato para uma casa faltando: botão "Forçar atualização deste dia" na barra do dia.
- Ainda aberto: no `chunk` aparecem 2 páginas vazias por bloco em `emptyPages` (ex.: 49, 41, 34, 27, 19, 10) que a varredura geral pula sem repetir — ver `docs/pendencias.md`.
