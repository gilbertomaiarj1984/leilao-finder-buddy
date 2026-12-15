import type { ReactNode } from "react";

import type { HouseAuctionInfo } from "./grouping";
import { todaySP } from "./use-auction-status";
import { usePresencialNowMap } from "./use-presencial-now";
import { isSeenLive } from "@/lib/auction-seen-live";
import type { PresencialNow } from "@/lib/presencial-now";
import { trackedAuctionStatus } from "@/lib/vinyl-parse";

/**
 * Pregão encerrado pelo MESMO critério do selo "Encerrado" (`useAuctionStatus`): fim sinalizado
 * pelo presencial, ou presencial que já foi visto ao vivo e parou de responder. `now` = lote em
 * pregão agora (null sem resposta). Não confundir com `info.status`, que é só a janela do horário.
 */
export function trackedEnded(
  info: HouseAuctionInfo | null,
  now: PresencialNow | null,
  today: string,
): boolean {
  if (!info) return false;
  const finished = Boolean(now && now.peca !== null && now.total !== null && now.peca >= now.total);
  const inProgress = Boolean(
    now && now.peca !== null && now.total !== null && now.peca < now.total,
  );
  return (
    trackedAuctionStatus(
      info.status,
      info.dayKey,
      { finished, inProgress, seenLive: isSeenLive(info.idLeilao, info.dayKey) },
      today,
    ) === "ended"
  );
}

/**
 * Divide itens (casas) em encerrados e em aberto. Encerrado = todos os pregões da casa com
 * `trackedEnded`. A faixa só existe quando sobra alguma casa em aberto; senão tudo segue normal.
 * Faixa recolhida "Encerrados (N)" no COMEÇO da lista (a ordem é por horário).
 */
export function EndedSplit<T>({
  items,
  infosOf,
  nameOf,
  render,
}: {
  items: T[];
  infosOf: (item: T) => (HouseAuctionInfo | null)[];
  nameOf: (item: T) => string;
  render: (item: T) => ReactNode;
}) {
  const urls = [
    ...new Set(
      items.flatMap((i) =>
        infosOf(i).flatMap((info) =>
          info && info.status && info.status !== "upcoming" && info.presencialUrl
            ? [info.presencialUrl]
            : [],
        ),
      ),
    ),
  ];
  const nowByUrl = usePresencialNowMap(urls);
  const today = todaySP();
  const isEnded = (item: T) => {
    const infos = infosOf(item);
    return (
      infos.length > 0 &&
      infos.every((info) =>
        trackedEnded(
          info,
          info?.presencialUrl ? (nowByUrl.get(info.presencialUrl) ?? null) : null,
          today,
        ),
      )
    );
  };
  const ended = items.some((i) => !isEnded(i)) ? items.filter(isEnded) : [];
  const open = items.filter((i) => !ended.includes(i));
  return (
    <>
      {ended.length ? <EndedFold names={ended.map(nameOf)}>{ended.map(render)}</EndedFold> : null}
      {open.map(render)}
    </>
  );
}

/** Faixa recolhida "Encerrados (N)"; abre com um toque. */
function EndedFold({ names, children }: { names: string[]; children: ReactNode }) {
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
