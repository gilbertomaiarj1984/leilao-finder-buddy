import { useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { groupDiscOptions } from "@/lib/lookout-disc-picker";
import type { LookoutItem } from "@/lib/lookout-match";

/**
 * Seletor de disco do "De olho": campo de busca (artista, álbum ou ano) + lista agrupada por
 * artista. Usado em "Mover só este lote" e em "Juntar".
 */
export function LookoutDiscPicker({
  options,
  placeholder,
  onPick,
}: {
  options: readonly LookoutItem[];
  placeholder: string;
  onPick: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => groupDiscOptions(options, query), [options, query]);
  return (
    <div className="w-full space-y-1">
      <Input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-8 text-xs"
      />
      <div className="max-h-64 overflow-y-auto rounded-md border border-input bg-background">
        {groups.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">Nenhum disco encontrado.</p>
        ) : (
          groups.map((g) => (
            <div key={g.artist}>
              <p className="sticky top-0 bg-muted px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {g.artist}
              </p>
              {g.options.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => onPick(o.id)}
                  className="block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                >
                  {o.label}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
