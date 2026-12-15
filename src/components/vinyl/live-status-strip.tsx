import { Loader2 } from "lucide-react";

/**
 * Faixa fina no topo (v0.213.0) dizendo O QUE ainda está sendo atualizado em segundo plano, para
 * ninguém ler como definitivo um valor que ainda é o da última varredura. Some sozinha ao terminar;
 * se a leitura de alguma casa falhar, vira um aviso com "tentar de novo".
 */
export function LiveStatusStrip({
  live,
  failed,
  tables,
  onRetry,
}: {
  live: number;
  failed: number;
  tables: boolean;
  onRetry: () => void;
}) {
  const parts: string[] = [];
  if (live > 0) parts.push(`valores ao vivo de ${live} lote${live === 1 ? "" : "s"}`);
  if (tables) parts.push("notas de IA, mercado e estado");
  if (parts.length === 0 && failed === 0) return null;
  return (
    <div
      role="status"
      className="mx-auto flex max-w-6xl items-center gap-2 px-4 py-1 text-xs text-muted-foreground"
    >
      {parts.length > 0 ? (
        <>
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>
            Atualizando em segundo plano: {parts.join(" · ")}. Valores em cinza ainda são da última
            varredura.
          </span>
        </>
      ) : (
        <span className="text-amber-700">
          {failed} lote{failed === 1 ? "" : "s"} sem leitura ao vivo (a casa não respondeu).{" "}
          <button type="button" className="underline" onClick={onRetry}>
            Tentar de novo
          </button>
        </span>
      )}
    </div>
  );
}
