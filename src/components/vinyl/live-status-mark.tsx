import { Loader2 } from "lucide-react";

/** Estado da leitura ao vivo de um lote (valor atual / próximo lance lidos da casa). */
export type LiveStatus = "loading" | "error";

/**
 * Marca discreta ao lado do "Atual": roda girando enquanto o valor ainda é o da última varredura
 * (confirmando ao vivo) e chip amarelo se a casa não respondeu. Sem estado, não renderiza nada.
 */
export function LiveStatusMark({ status }: { status?: LiveStatus }) {
  if (status === "loading")
    return (
      <span
        className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
        title="Confirmando o valor ao vivo na casa — por ora é o da última varredura"
      >
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        atualizando
      </span>
    );
  if (status === "error")
    return (
      <span
        className="rounded-full bg-amber-100 px-1.5 text-[10px] text-amber-800"
        title="Não foi possível ler o valor ao vivo; o mostrado é o da última varredura"
      >
        desatualizado
      </span>
    );
  return null;
}
