-- =====================================================================
-- Setup consolidado do schema (estado final das migrations existentes).
-- Não é mais Supabase hospedado — Postgres próprio em VPS (Docker Compose),
-- reaplicado automaticamente pelo `deploy.yml` a cada deploy (idempotente,
-- tudo `IF NOT EXISTS`; ver docs/notas-desenvolvimento.md, "Restrições do
-- ambiente"). `anon`/`authenticated`/`service_role` abaixo são papéis do
-- Postgres do Supabase (não existem por padrão aqui) — recriados como
-- NOLOGIN logo abaixo só para preservar as políticas de RLS herdadas da
-- migração; a conexão real do app (`DATABASE_URL`) usa o dono das tabelas
-- (`POSTGRES_USER`), que ignora RLS por padrão (dono da tabela sempre
-- ignora RLS, a menos que a tabela tenha FORCE ROW LEVEL SECURITY).
--
-- Estado de segurança: RLS habilitado em todas as tabelas e acesso
-- concedido apenas a service_role.
-- =====================================================================

-- Papéis herdados do Supabase (não existem por padrão no Postgres puro) —
-- recriados aqui, idempotente, só para as linhas de RLS abaixo não falharem
-- num Postgres novo/self-hosted (achado v0.72.1: o deploy.yml passou a
-- reaplicar este arquivo contra o Postgres já rodando e a GRANT em
-- `service_role` — que nunca existiu como papel real neste Postgres,
-- só era decorativo — travava o script inteiro no meio, antes de chegar
-- nas tabelas mais recentes como `excluded_lots`).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END $$;

-- Função utilitária de updated_at (usada pelos triggers abaixo)
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$
LANGUAGE plpgsql SET search_path = public;

-- ---------------------------------------------------------------------
-- seen_auctions
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.seen_auctions (
  id_leilao TEXT PRIMARY KEY,
  house TEXT NOT NULL,
  house_url TEXT,
  entry_url TEXT,
  day_key TEXT NOT NULL,
  start_time TEXT NOT NULL,
  starts_at TIMESTAMPTZ,
  lot_count INTEGER NOT NULL DEFAULT 0,
  sample_titles TEXT[] NOT NULL DEFAULT '{}',
  uf TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- lots
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lots (
  id text PRIMARY KEY,
  id_leilao text NOT NULL,
  id_peca text NOT NULL,
  base text NOT NULL,
  lote text NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  image text,
  price text NOT NULL DEFAULT '',
  day_key text NOT NULL,
  start_time text NOT NULL DEFAULT '',
  uf text NOT NULL DEFAULT '',
  house text NOT NULL DEFAULT '',
  house_url text NOT NULL DEFAULT '',
  artist text NOT NULL DEFAULT '',
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lots_day_key_idx ON public.lots (day_key);
CREATE INDEX IF NOT EXISTS lots_id_leilao_idx ON public.lots (id_leilao);

DROP TRIGGER IF EXISTS update_lots_updated_at ON public.lots;
CREATE TRIGGER update_lots_updated_at BEFORE UPDATE ON public.lots
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- known_artists
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.known_artists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS update_known_artists_updated_at ON public.known_artists;
CREATE TRIGGER update_known_artists_updated_at BEFORE UPDATE ON public.known_artists
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- app_state
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.app_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- lot_ai — avaliação da IA por lote (cache durável; 1 avaliação por disco).
-- `id` casa com lots.id ("${idLeilao}-${idPeca}"); `title_hash` guarda o hash
-- do título avaliado, então só re-avaliamos quando o título muda.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lot_ai (
  id           text PRIMARY KEY,
  title_hash   text NOT NULL,
  score        integer,
  rarity       text,
  deal         text,
  album        text,           -- artista/álbum identificado (da capa, quando houver)
  reason       text,
  tags         jsonb NOT NULL DEFAULT '[]',
  model        text,
  evaluated_at timestamptz NOT NULL DEFAULT now()
);
-- Preço (R$) do lote NO MOMENTO da avaliação — a nota mistura raridade + oportunidade, então
-- quando o preço de um vigiado/lance sobe o bastante a avaliação é refeita (ver
-- `src/lib/ai-reprice.ts`). NULL = avaliação antiga (antes desta coluna) ou sem preço.
ALTER TABLE public.lot_ai ADD COLUMN IF NOT EXISTS eval_price numeric;
-- Tracklist do álbum devolvida pela IA na avaliação: [{side, title, fame}] com fame
-- 'alta' | 'media' | 'baixa' (verde/amarelo/vermelho no card). NULL = ainda não informada.
ALTER TABLE public.lot_ai ADD COLUMN IF NOT EXISTS tracklist jsonb;
-- Análise PROFUNDA dos vigiados (botão "Analisar vigiados", ver `src/lib/ai-deep.ts`): descritivo do
-- álbum, estado lido do texto completo, sinergia com a coleção e análise de preço. NULL = só nota simples.
ALTER TABLE public.lot_ai ADD COLUMN IF NOT EXISTS deep jsonb;

-- ---------------------------------------------------------------------
-- lot_ident — identificação SIMPLIFICADA da IA por lote (só artista/álbum/ano).
-- Roda para TODOS os lotes (independente do modo da avaliação completa `lot_ai`),
-- de forma barata: 1ª passada só com o TÍTULO; quando a confiança vem baixa,
-- uma 2ª passada usa a CAPA (`source` marca de onde veio). `id` = lots.id;
-- `title_hash` re-identifica quando o título muda.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lot_ident (
  id           text PRIMARY KEY,
  title_hash   text NOT NULL,
  album        text,           -- "Artista - Álbum" identificado
  year         integer,        -- ano quando a IA souber
  confidence   text,           -- 'alta' | 'media' | 'baixa'
  source       text,           -- 'title' (só título) | 'image' (usou a capa)
  model        text,
  evaluated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- Checagem visual "é vinil/LP?" dos lotes de pregões pequenos (< 10 lotes). Só marca; nunca apaga.
CREATE TABLE IF NOT EXISTS public.lot_vinyl_check (
  id         text PRIMARY KEY REFERENCES public.lots(id) ON DELETE CASCADE,
  title_hash text NOT NULL,
  is_vinyl   boolean NOT NULL,
  confidence text,            -- 'alta' | 'media' | 'baixa'
  reason     text,            -- o que a IA viu (ex.: "CD", "livro")
  model      text,
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- lot_market — âncora de mercado do Discogs por lote (cache; best-effort).
-- `id` = lots.id; `basis` = hash de (album||title) consultado (invalida o cache
-- quando a identificação muda). `matched=false` guarda os que não casaram, para
-- não reconsultar toda rodada. Preços em BRL (stats com curr_abbr=BRL).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lot_market (
  id                  text PRIMARY KEY,
  basis               text NOT NULL,
  matched             boolean NOT NULL DEFAULT false,
  release_id          integer,
  release_title       text,
  year                integer,
  num_for_sale        integer,
  lowest_price        numeric,
  currency            text,
  suggested_price     numeric,
  suggested_condition text,
  have                integer,
  want                integer,
  price_low_br        numeric,  -- menor total (preço + frete) entre vendedores do Brasil
  price_high_br       numeric,  -- maior total (preço + frete) entre vendedores do Brasil
  num_for_sale_br     integer,  -- nº de anúncios de vendedores BR considerados
  checked_at          timestamptz NOT NULL DEFAULT now()
);
-- Colunas da faixa de preço BR adicionadas depois (bancos já criados): idempotente.
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS price_low_br    numeric;
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS price_high_br   numeric;
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS num_for_sale_br integer;
-- Preço sugerido de TODAS as condições (BRL), ex.: {"NM": 66.27, "VG+": 50.68}. O veredicto usa a
-- condição do lote. NULL = ainda não coletado (o cron preenche); {} = consultado, sem sugestões.
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS suggested_by_condition jsonb;
-- Evidência do casamento com o Discogs (país, formato, cobertura do título/artista): auditar um preço estranho.
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS match_info jsonb;
-- Master do Discogs do release casado (v0.182.0): o mesmo álbum e suas reedições compartilham o master.
ALTER TABLE public.lot_market ADD COLUMN IF NOT EXISTS master_id integer;

-- (A antiga tabela `wantlist_items` — "Sondagem" — foi descontinuada na v0.149.0, migrada para
-- `lookout_items` (De olho) e removida na v0.151.0.)

-- ---------------------------------------------------------------------
-- lot_condition — cache de estado (Disco/Capa) por lote p/ os cards PRÉ-leilão.
-- Alimentado pelo CATÁLOGO da casa (descritivo no tooltip do card), sem abrir a
-- peca.asp lote a lote. `id` = lots.id; `title_hash` re-avalia quando o título muda.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lot_condition (
  id           text PRIMARY KEY,
  title_hash   text NOT NULL,
  media        text NOT NULL DEFAULT '',
  sleeve       text NOT NULL DEFAULT '',
  insert_state text NOT NULL DEFAULT '',
  score        integer,
  faixa        text NOT NULL DEFAULT '',
  source       text NOT NULL DEFAULT '',
  views        integer,
  bids         integer,
  evaluated_at timestamptz NOT NULL DEFAULT now()
);
-- Sinais de demanda (VISITAS/QTDLANCE) do catálogo, adicionados depois (idempotente).
ALTER TABLE public.lot_condition ADD COLUMN IF NOT EXISTS views integer;
ALTER TABLE public.lot_condition ADD COLUMN IF NOT EXISTS bids  integer;
-- Quando views/bids foram lidos do catálogo (relidos a cada ~30 min pelo step `demand` do cron).
ALTER TABLE public.lot_condition ADD COLUMN IF NOT EXISTS demand_at timestamptz;
-- Descrição completa do lote (tooltip do catálogo da casa), limpa e truncada — vai no prompt da IA.
ALTER TABLE public.lot_condition ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';

-- ---------------------------------------------------------------------
-- lot_sales — histórico de vendas dos lotes (base do Vinil Analytics).
-- Capturado do catálogo da casa (`catalogo.asp`) DEPOIS do leilão: 1 requisição
-- por leilão, não lote a lote. `sold_date` = data do LEILÃO (âncora temporal do
-- histórico). Estado (Disco/Capa) é o melhor que o texto do card permite.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lot_sales (
  lot_id         text PRIMARY KEY,               -- "${idLeilao}-${idPeca}"
  id_leilao      text NOT NULL,
  id_peca        text NOT NULL,
  artist         text NOT NULL DEFAULT '',
  title          text NOT NULL DEFAULT '',
  sold_price     numeric,
  sold_price_raw text NOT NULL DEFAULT '',
  sold_date      date,
  house          text NOT NULL DEFAULT '',
  uf             text NOT NULL DEFAULT '',
  media          text NOT NULL DEFAULT '',
  sleeve         text NOT NULL DEFAULT '',
  score          integer,
  faixa          text NOT NULL DEFAULT '',
  insert_state   text NOT NULL DEFAULT '',
  source_url     text NOT NULL DEFAULT '',
  views          integer,
  bids           integer,
  fee_pct        numeric,
  initial_price  numeric,
  orig_text      text NOT NULL DEFAULT '',        -- descritivo completo do catálogo (texto original)
  bundle         boolean NOT NULL DEFAULT false,  -- lote/kit com vários discos (preço do CONJUNTO)
  captured_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lot_sales_artist_idx ON public.lot_sales (artist);
CREATE INDEX IF NOT EXISTS lot_sales_sold_date_idx ON public.lot_sales (sold_date);
-- Sinais ricos do catálogo (demanda/taxa/valor inicial), adicionados depois (idempotente).
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS views         integer;
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS bids          integer;
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS fee_pct       numeric;
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS initial_price numeric;
-- Texto original completo do card do catálogo (preservado após a reidentificação por IA).
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS orig_text     text NOT NULL DEFAULT '';
-- Sinal de lote/kit (vários discos no mesmo preço), calculado na captura a partir de `orig_text`
-- — evita reler `orig_text` (coluna mais pesada) só para filtrar lotes no Vinil Analytics.
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS bundle        boolean NOT NULL DEFAULT false;
-- Thumbnail pequeno/comprimido (WEBP, ~200px, nosso storage em `/collection/sales/<lot_id>.webp`
-- — mesmo volume em disco das fotos da Coleção) só para AJUDAR a identificação visual no Vinil
-- Analytics — NUNCA a URL crua do CDN do catálogo (que morre pouco depois do leilão). NULL =
-- ainda não tentado (retenta); '' = tentado sem imagem-fonte disponível (marcador definitivo,
-- não retenta). Ver `captureSaleThumbnail`/`backfillSaleThumbnails` em `lot-sales.server.ts`.
ALTER TABLE public.lot_sales ADD COLUMN IF NOT EXISTS image         text;

-- ---------------------------------------------------------------------
-- get_unidentified_lot_sales — anti-join (lot_sales sem linha em lot_ident), limitado.
-- Usado por `reidentifyAllSales` para não baixar as duas tabelas inteiras a cada chamada.
-- Exige que o lote AINDA exista em `lots` (v0.76.4): `lot_ident` tem FK ON DELETE CASCADE
-- pra `lots(id)`, então uma venda de lote já podado/excluído NUNCA consegue ganhar linha em
-- `lot_ident` — sem esse filtro, a mesma venda órfã volta pra sempre como "não identificada"
-- e o cron gasta uma chamada de IA por rodada nela, sem nunca convergir.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_unidentified_lot_sales(p_limit integer)
RETURNS SETOF public.lot_sales
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT ls.*
  FROM public.lot_sales ls
  WHERE NOT EXISTS (SELECT 1 FROM public.lot_ident li WHERE li.id = ls.lot_id)
    AND EXISTS (SELECT 1 FROM public.lots l WHERE l.id = ls.lot_id)
  ORDER BY ls.lot_id
  LIMIT p_limit;
$$;

REVOKE ALL ON FUNCTION public.get_unidentified_lot_sales(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_unidentified_lot_sales(integer) TO service_role;

-- ---------------------------------------------------------------------
-- collection_items
-- Catálogo da coleção de vinil do usuário. Populado manualmente e pela
-- varredura de "Minhas compras" (conta_site.asp?l=6): cada lote de vinil
-- arrematado vira um item (de-dup por `lot_id`; a varredura só ACRESCENTA,
-- nunca sobrescreve o que o usuário editou). Agrupado por `artist` na UI;
-- `album`/`year`/faixa Discogs são semeados no import a partir da
-- identificação já gravada (lot_ai/lot_ident) e do mercado (lot_market).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.collection_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id           text UNIQUE,                     -- "${idLeilao}-${idPeca}"; null = item manual
  source           text NOT NULL DEFAULT 'auction', -- 'auction' | 'manual'
  artist           text NOT NULL DEFAULT '',
  album            text NOT NULL DEFAULT '',
  title            text NOT NULL DEFAULT '',
  year             integer,
  image            text,
  house            text NOT NULL DEFAULT '',
  uf               text NOT NULL DEFAULT '',
  won_price        text NOT NULL DEFAULT '',        -- valor pago (texto BR "R$ 1.234,56")
  won_date         date,
  condition_media  text NOT NULL DEFAULT '',        -- estado da mídia (grading)
  condition_sleeve text NOT NULL DEFAULT '',        -- estado da capa (grading)
  notes            text NOT NULL DEFAULT '',
  description      text NOT NULL DEFAULT '',         -- descritivo do disco (buscado pela IA)
  tags             text[] NOT NULL DEFAULT '{}',
  market_low       text,                            -- snapshot da faixa Discogs BR (menor)
  market_high      text,                            -- snapshot da faixa Discogs BR (maior)
  source_url       text NOT NULL DEFAULT '',        -- link do lote no leiloeiro
  position         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collection_items_artist_idx ON public.collection_items (artist);
-- Coluna adicionada depois (bancos já criados): descritivo do disco buscado pela IA.
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
-- Compra de origem de um disco extra (lote com vários LPs fracionado no "Enviar para a coleção").
-- Só rastro: `lot_id` segue único e fica com o disco principal.
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS origin_lot_id text;
CREATE INDEX IF NOT EXISTS collection_items_origin_lot_idx ON public.collection_items (origin_lot_id);
-- Tracklist do disco (mesmo formato de lot_ai.tracklist), buscada pela IA sob demanda.
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS tracklist jsonb;
-- Código de barras (EAN/UPC) ou nº de catálogo do disco — lido pela câmera; ancora a busca no Discogs.
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT '';
-- Edição e master do Discogs (v0.182.0) — mesmo significado de `lookout_items.edition/master_id`.
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS edition text;
ALTER TABLE public.collection_items ADD COLUMN IF NOT EXISTS master_id integer;

DROP TRIGGER IF EXISTS update_collection_items_updated_at ON public.collection_items;
CREATE TRIGGER update_collection_items_updated_at BEFORE UPDATE ON public.collection_items
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- purchases
-- Histórico de compras (vinil) do usuário, lido de "Minhas compras"
-- (conta_site.asp?l=6), varredura INCREMENTAL por leilão (id=<idLeilao>).
-- De-dup por `lot_id` ("${idLeilao}-${idPeca}"). Só vinil (looksNonVinyl).
-- Independente de `collection_items` (mesma descoberta de leilões vencidos,
-- gravação separada — um lote pode aparecer nas duas tabelas).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.purchases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id       text UNIQUE NOT NULL,      -- "${idLeilao}-${idPeca}"
  id_peca      text NOT NULL,
  id_leilao    text NOT NULL,
  base         text NOT NULL DEFAULT '0',
  lote         text NOT NULL DEFAULT '',
  title        text NOT NULL DEFAULT '',
  won_price    text NOT NULL DEFAULT '',  -- valor pago (texto BR "R$ 70,00")
  won_date     date,
  url          text NOT NULL DEFAULT '',
  image        text,
  house        text NOT NULL DEFAULT '',
  uf           text NOT NULL DEFAULT '',
  domain       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS purchases_won_date_idx ON public.purchases (won_date DESC NULLS LAST, created_at DESC);
CREATE INDEX IF NOT EXISTS purchases_house_idx ON public.purchases (house);
CREATE INDEX IF NOT EXISTS purchases_id_leilao_idx ON public.purchases (id_leilao);

DROP TRIGGER IF EXISTS update_purchases_updated_at ON public.purchases;
CREATE TRIGGER update_purchases_updated_at BEFORE UPDATE ON public.purchases
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- shipments + purchase_auctions
-- Acompanhamento de pagamento/envio das compras POR PREGÃO (`id_leilao`).
-- `purchase_auctions` só tem linha quando o usuário mexeu no pregão (ausência =
-- "aberto"), por isso a sync de `purchases` nunca sobrescreve o status.
-- `shipments` = remessa que junta pregões "na guarda" da MESMA casa (frete
-- único + rastreio). Histórico: supabase/migrations/20261012120000_purchase_shipping.sql.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shipments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  house       text NOT NULL DEFAULT '',
  freight     numeric(10,2) NOT NULL DEFAULT 0,
  tracking    text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.purchase_auctions (
  id_leilao    text PRIMARY KEY,
  status       text NOT NULL DEFAULT 'aberto'
               CHECK (status IN ('aberto','frete','pago','guarda','transito','recebido')),
  paid_at      date,
  received_at  date,
  note         text NOT NULL DEFAULT '',
  shipment_id  uuid REFERENCES public.shipments(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- v0.131.0: novo status "frete" (em aberto, aguardando retorno do frete). O CHECK inline do
-- CREATE TABLE acima só vale em banco novo; recria-o aqui para bancos que já têm a tabela.
ALTER TABLE public.purchase_auctions DROP CONSTRAINT IF EXISTS purchase_auctions_status_check;
ALTER TABLE public.purchase_auctions ADD CONSTRAINT purchase_auctions_status_check
  CHECK (status IN ('aberto','frete','pago','guarda','transito','recebido'));
-- v0.193.0: loja que de fato vende/envia o pregão quando difere da casa do LeilõesBR (leiloeiro que
-- hospeda lojas sem site próprio). Vazio = a própria casa. Histórico: migrations/20261112160000_*.
ALTER TABLE public.purchase_auctions ADD COLUMN IF NOT EXISTS store text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS purchase_auctions_shipment_idx ON public.purchase_auctions (shipment_id);

-- v0.197.0: contatos lidos da página de cada pregão (bloco "Local") para reconhecer a LOJA de pregões
-- novos de leiloeiros que hospedam várias lojas, e de onde veio a loja de um pregão
-- ('manual' | 'confirmado' | 'auto'; '' = sem loja). Histórico: migrations/20261113120000_*.
CREATE TABLE IF NOT EXISTS public.auction_contacts (
  id_leilao     text PRIMARY KEY,
  domain        text NOT NULL DEFAULT '',
  strong        text[] NOT NULL DEFAULT '{}',
  weak          text[] NOT NULL DEFAULT '{}',
  model         text NOT NULL DEFAULT '',
  local_text    text NOT NULL DEFAULT '',
  ok            boolean NOT NULL DEFAULT true,
  note          text NOT NULL DEFAULT '',
  suggest_store text NOT NULL DEFAULT '',
  suggest_via   text NOT NULL DEFAULT '',
  linked_via    text NOT NULL DEFAULT '',
  fetched_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.purchase_auctions ADD COLUMN IF NOT EXISTS store_source text NOT NULL DEFAULT '';
-- Lojas informadas antes desta versão (v0.193.0–v0.196) foram informadas à mão.
UPDATE public.purchase_auctions SET store_source = 'manual' WHERE store <> '' AND store_source = '';

DROP TRIGGER IF EXISTS update_shipments_updated_at ON public.shipments;
CREATE TRIGGER update_shipments_updated_at BEFORE UPDATE ON public.shipments
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
DROP TRIGGER IF EXISTS update_purchase_auctions_updated_at ON public.purchase_auctions;
CREATE TRIGGER update_purchase_auctions_updated_at BEFORE UPDATE ON public.purchase_auctions
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- purchase_calibration — calibração da IA com as compras RECEBIDAS (v0.150.0, painel de IA).
-- `snapshot` = o que a IA/o leitor de estado/o Discogs diziam do lote NA ÉPOCA da compra (o lote sai
-- de `lots` 10 dias depois; sem FK de propósito — a compra sobrevive). `real_*`, `verdict` e `note`
-- são a opinião do usuário depois que o disco chegou. Histórico:
-- supabase/migrations/20261015140000_purchase_calibration.sql.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.purchase_calibration (
  lot_id       text PRIMARY KEY,                       -- = purchases.lot_id
  snapshot     jsonb NOT NULL DEFAULT '{}'::jsonb,
  snapshot_at  timestamptz,
  real_media   text NOT NULL DEFAULT '',               -- estado real do disco ('' = não informado)
  real_sleeve  text NOT NULL DEFAULT '',
  real_score   integer,                                -- nota (0–100) que o usuário daria
  verdict      text NOT NULL DEFAULT '' CHECK (verdict IN ('', 'valeu', 'ok', 'nao_valeu')),
  note         text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS update_purchase_calibration_updated_at ON public.purchase_calibration;
CREATE TRIGGER update_purchase_calibration_updated_at BEFORE UPDATE ON public.purchase_calibration
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- excluded_lots — lotes excluídos manualmente pelo usuário. `id` é a mesma PK
-- de `lots.id`: serve de lista negra (o cron nunca reinsere, ver
-- src/lib/lot-exclusion.server.ts) e sobrevive ao DELETE físico do lote em `lots`
-- (documenta que ele foi apagado, mesma razão de `lot_sales` nunca cascatear com
-- `lots`). `keywords` alimenta a heurística de "possível lixo" (ver
-- src/lib/lot-exclusion.ts) — sem IA, por enquanto. Histórico: migração
-- supabase/migrations/20260922000000_excluded_lots.sql.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.excluded_lots (
  id           text PRIMARY KEY,
  title        text NOT NULL,
  house        text NOT NULL DEFAULT '',
  artist       text NOT NULL DEFAULT '',
  reason       text,
  keywords     text[] NOT NULL DEFAULT '{}',
  excluded_by  text NOT NULL DEFAULT '',
  excluded_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS excluded_lots_keywords_gin_idx
  ON public.excluded_lots USING GIN (keywords);

-- ---------------------------------------------------------------------
-- lookout_items — "Ficar de olho": discos que o usuário quer MUITO e quer reconhecer quando
-- reaparecerem em leilões futuros. Guarda um SNAPSHOT do lote de origem (sem FK para `lots`:
-- `pruneOutOfWindow` apaga lotes antigos e o marcador não pode ir junto). `artist`/`album`/`year`
-- alimentam o casamento (src/lib/lookout-match.ts); `max_price` é o teto opcional. Histórico:
-- supabase/migrations/20261005120000_lookout.sql.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lookout_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id       text UNIQUE NOT NULL,      -- lote de origem ("${idLeilao}-${idPeca}")
  artist       text NOT NULL DEFAULT '',
  album        text NOT NULL DEFAULT '',
  year         integer,
  title        text NOT NULL DEFAULT '',
  house        text NOT NULL DEFAULT '',
  image        text,
  url          text NOT NULL DEFAULT '',
  day_key      text NOT NULL DEFAULT '',
  max_price    numeric,                   -- teto (R$), opcional
  note         text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'active', -- active | acquired | dismissed
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lookout_items_status_idx ON public.lookout_items (status, created_at DESC);
-- Álbuns "juntados" a este item (mesmo disco com outro nome/edição): lista de snapshots
-- [{lotId, artist, album, year, title, house, image, url, dayKey}] (v0.117.0).
ALTER TABLE public.lookout_items ADD COLUMN IF NOT EXISTS merged jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Palavras/frases extras do usuário ("1971", "edição de luxo"): um lote do MESMO artista que as
-- contém casa com o item, mesmo com álbum/ano diferentes (v0.118.0).
ALTER TABLE public.lookout_items ADD COLUMN IF NOT EXISTS terms jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Edição (v0.182.0): 'modern' = reedição moderna (outro disco p/ o colecionador); 'period' = reedição
-- de época que é o MESMO disco do original (homônimos). NULL = disco normal. `master_id` = master do
-- Discogs (liga original e reedições): NULL = ainda não consultado; 0 = consultado, sem master.
ALTER TABLE public.lookout_items ADD COLUMN IF NOT EXISTS edition text;
ALTER TABLE public.lookout_items ADD COLUMN IF NOT EXISTS master_id integer;

DROP TRIGGER IF EXISTS update_lookout_items_updated_at ON public.lookout_items;
CREATE TRIGGER update_lookout_items_updated_at BEFORE UPDATE ON public.lookout_items
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- push_subscriptions — inscrições de Web Push (PWA, v0.138.0): uma linha por navegador/aparelho
-- que ativou "Avisos no aparelho". `endpoint` é a chave natural (URL do serviço de push);
-- inscrições mortas (404/410) são apagadas no envio (src/lib/push.server.ts).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  endpoint    text PRIMARY KEY,
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  user_agent  text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- FKs de limpeza (Fase 5 da migração para VPS): `lot_ai`/`lot_ident`/`lot_market`/
-- `lot_condition` (todos com `id` = `lots.id`) viram órfãos quando `pruneOutOfWindow`
-- apaga de `lots` os lotes fora da janela de dias. `ON DELETE CASCADE` evita isso dali
-- pra frente. ⚠️ NUNCA cascatear `lot_sales` → `lots`: é o arquivo permanente de vendas.
-- Idempotente: `pg_constraint` checado antes do `ADD CONSTRAINT` (que não tem
-- `IF NOT EXISTS`). Limpa os órfãos já acumulados antes do `ADD CONSTRAINT` — em produção
-- o schema veio de `pg_restore`, nunca rodou de fato este `setup.sql` nem a migração
-- `20260917120000_orphans_fk_cascade.sql` antes do auto-apply da v0.72.0, então órfãos de
-- antes da Fase 5 ainda estavam lá e travavam o `ADD CONSTRAINT` (violação de FK).
-- ---------------------------------------------------------------------
DELETE FROM public.lot_ai        la WHERE NOT EXISTS (SELECT 1 FROM public.lots l WHERE l.id = la.id);
DELETE FROM public.lot_ident     li WHERE NOT EXISTS (SELECT 1 FROM public.lots l WHERE l.id = li.id);
DELETE FROM public.lot_market    lm WHERE NOT EXISTS (SELECT 1 FROM public.lots l WHERE l.id = lm.id);
DELETE FROM public.lot_condition lc WHERE NOT EXISTS (SELECT 1 FROM public.lots l WHERE l.id = lc.id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lot_ai_id_fkey') THEN
    ALTER TABLE public.lot_ai
      ADD CONSTRAINT lot_ai_id_fkey FOREIGN KEY (id) REFERENCES public.lots(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lot_ident_id_fkey') THEN
    ALTER TABLE public.lot_ident
      ADD CONSTRAINT lot_ident_id_fkey FOREIGN KEY (id) REFERENCES public.lots(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lot_market_id_fkey') THEN
    ALTER TABLE public.lot_market
      ADD CONSTRAINT lot_market_id_fkey FOREIGN KEY (id) REFERENCES public.lots(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lot_condition_id_fkey') THEN
    ALTER TABLE public.lot_condition
      ADD CONSTRAINT lot_condition_id_fkey FOREIGN KEY (id) REFERENCES public.lots(id) ON DELETE CASCADE;
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Segurança: RLS on + acesso somente para service_role (estado final)
-- ---------------------------------------------------------------------
ALTER TABLE public.seen_auctions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lots           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.known_artists  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_state      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lot_ai         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lot_ident      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lot_market     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lot_condition  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lot_sales      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collection_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchases        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shipments          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_auctions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.excluded_lots    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lookout_items    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_calibration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.seen_auctions  FROM anon, authenticated;
REVOKE ALL ON public.lots           FROM anon, authenticated;
REVOKE ALL ON public.known_artists  FROM anon, authenticated;
REVOKE ALL ON public.app_state      FROM anon, authenticated;
REVOKE ALL ON public.lot_ai         FROM anon, authenticated;
REVOKE ALL ON public.lot_ident      FROM anon, authenticated;
REVOKE ALL ON public.lot_market     FROM anon, authenticated;
REVOKE ALL ON public.lot_condition  FROM anon, authenticated;
REVOKE ALL ON public.lot_sales      FROM anon, authenticated;
REVOKE ALL ON public.collection_items FROM anon, authenticated;
REVOKE ALL ON public.purchases        FROM anon, authenticated;
REVOKE ALL ON public.shipments          FROM anon, authenticated;
REVOKE ALL ON public.purchase_auctions  FROM anon, authenticated;
REVOKE ALL ON public.excluded_lots    FROM anon, authenticated;
REVOKE ALL ON public.lookout_items    FROM anon, authenticated;
REVOKE ALL ON public.push_subscriptions FROM anon, authenticated;

GRANT ALL ON public.seen_auctions  TO service_role;
GRANT ALL ON public.lots           TO service_role;
GRANT ALL ON public.known_artists  TO service_role;
GRANT ALL ON public.app_state      TO service_role;
GRANT ALL ON public.lot_ai         TO service_role;
GRANT ALL ON public.lot_ident      TO service_role;
GRANT ALL ON public.lot_market     TO service_role;
GRANT ALL ON public.lot_condition  TO service_role;
GRANT ALL ON public.lot_sales      TO service_role;
GRANT ALL ON public.collection_items TO service_role;
GRANT ALL ON public.purchases        TO service_role;
GRANT ALL ON public.shipments          TO service_role;
GRANT ALL ON public.purchase_auctions  TO service_role;
GRANT ALL ON public.excluded_lots    TO service_role;
GRANT ALL ON public.lookout_items    TO service_role;
GRANT ALL ON public.push_subscriptions TO service_role;
