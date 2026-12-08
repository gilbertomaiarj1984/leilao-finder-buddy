import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { runVinylCheckNow } from "@/lib/ai.functions";
import { queryKeys } from "@/lib/queries";

/**
 * "Conferir vinil por imagem": roda AGORA a checagem visual (a mesma do cron) nos pregões com menos
 * de 10 lotes que já estão no sistema. Repete em blocos de 40 até esvaziar a fila; só marca os
 * lotes ("IA: não parece vinil"), nunca apaga nem esconde.
 */
export function VinylCheckCard() {
  const run = useServerFn(runVinylCheckNow);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    let checked = 0;
    let flagged = 0;
    try {
      for (let i = 0; i < 25; i++) {
        const r = await run();
        if ("skipped" in r) {
          toast.error(`Checagem não rodou: ${r.skipped}`);
          return;
        }
        checked += r.checked;
        flagged += r.flagged;
        setProgress(`${checked} conferidos, ${flagged} marcados`);
        if (r.done) break;
        if (r.checked === 0) {
          toast.error(r.error ? `A IA falhou: ${r.error}` : "A IA não respondeu; tente de novo.");
          break;
        }
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.notVinylMarks });
      toast.success(`Checagem: ${checked} lotes conferidos, ${flagged} marcados como não-vinil.`);
    } catch (error) {
      toast.error((error as Error).message || "Falha na checagem.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-md border border-border bg-card p-3">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Conferir vinil por imagem
      </h2>
      <Button size="sm" onClick={() => void start()} disabled={busy}>
        {busy ? "Conferindo…" : "Conferir pregões pequenos agora"}
      </Button>
      {progress ? <span className="ml-3 text-xs text-muted-foreground">{progress}</span> : null}
      <p className="mt-3 text-xs text-muted-foreground">
        Pregões com menos de 10 lotes costumam ser lojas que misturam itens. A IA olha a capa de
        cada lote e marca os que não parecem disco ("🖼 IA: não parece vinil"). Só marca, nada é
        escondido. O cron faz o mesmo sozinho nos pregões novos, e o que a IA descarta ensina o
        aviso "possível lixo" por texto.
      </p>
    </section>
  );
}
