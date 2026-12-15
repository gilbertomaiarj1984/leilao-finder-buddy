import type { ReactNode } from "react";

/**
 * Faixa recolhida "Encerrados (N)" no começo da lista (a ordem é por horário, então o que já
 * encerrou fica antes do que ainda vai acontecer). Abre com um toque.
 */
export function EndedFold({ names, children }: { names: string[]; children: ReactNode }) {
  return (
    <details className="group rounded-xl border border-dashed border-red-900/70 bg-red-950/10 p-3">
      <summary className="cursor-pointer list-none text-sm text-red-300 marker:hidden">
        <span className="mr-1 inline-block transition-transform group-open:rotate-90">▸</span>
        Encerrados ({names.length}){" "}
        <span className="text-xs text-muted-foreground">— {names.join(", ")}</span>
      </summary>
      <div className="mt-4 space-y-8 opacity-70">{children}</div>
    </details>
  );
}
