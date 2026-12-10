import { lookoutLabel, type LookoutItem } from "@/lib/lookout-match";
import { normalizeForMatch } from "@/lib/vinyl-parse";

type DiscOption = { id: string; label: string };
type DiscGroup = { artist: string; options: DiscOption[] };

const NO_ARTIST = "Sem artista";

/**
 * Agrupa os discos do "De olho" por artista (A–Z, sem acento) e filtra pela busca: cada palavra
 * digitada precisa aparecer no artista, álbum ou ano (sem acento, sem maiúsculas). Dentro do
 * artista os álbuns ficam em ordem alfabética.
 */
export function groupDiscOptions(
  items: readonly Pick<LookoutItem, "id" | "title" | "artist" | "album" | "year">[],
  query: string,
): DiscGroup[] {
  const words = normalizeForMatch(query).split(" ").filter(Boolean);
  const groups = new Map<string, { artist: string; options: DiscOption[] }>();
  for (const it of items) {
    const artist = it.artist?.trim() || NO_ARTIST;
    const label = lookoutLabel(it) || it.title;
    if (words.length) {
      const hay = normalizeForMatch(`${artist} ${it.album ?? ""} ${it.year ?? ""} ${it.title}`);
      if (!words.every((w) => hay.includes(w))) continue;
    }
    const key = normalizeForMatch(artist) || artist;
    const g = groups.get(key) ?? { artist, options: [] };
    g.options.push({ id: it.id, label });
    groups.set(key, g);
  }
  const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });
  return [...groups.values()]
    .map((g) => ({
      artist: g.artist,
      options: g.options.sort((a, b) => collator.compare(a.label, b.label)),
    }))
    .sort((a, b) => {
      if (a.artist === NO_ARTIST) return 1;
      if (b.artist === NO_ARTIST) return -1;
      return collator.compare(a.artist, b.artist);
    });
}
