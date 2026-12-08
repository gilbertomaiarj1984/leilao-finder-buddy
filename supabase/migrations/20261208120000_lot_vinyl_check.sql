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
