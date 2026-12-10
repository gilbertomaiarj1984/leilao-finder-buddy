import { describe, expect, test } from "bun:test";

import { groupDiscOptions } from "../src/lib/lookout-disc-picker";

const items = [
  { id: "1", title: "t1", artist: "Milton Nascimento", album: "Clube da Esquina", year: 1972 },
  { id: "2", title: "t2", artist: "Caetano Veloso", album: "Transa", year: 1972 },
  { id: "3", title: "t3", artist: "milton nascimento", album: "Milagre dos Peixes", year: 1973 },
  { id: "4", title: "Lote misto", artist: "", album: "", year: null },
];

describe("groupDiscOptions", () => {
  test("agrupa por artista em ordem alfabética, sem artista no fim", () => {
    const g = groupDiscOptions(items, "");
    expect(g.map((x) => x.artist)).toEqual(["Caetano Veloso", "Milton Nascimento", "Sem artista"]);
    expect(g[1]!.options.map((o) => o.id)).toEqual(["1", "3"]);
  });

  test("busca ignora acento e maiúsculas e exige todas as palavras", () => {
    expect(groupDiscOptions(items, "MILTÃO")).toEqual([]);
    const g = groupDiscOptions(items, "milton peixes");
    expect(g).toHaveLength(1);
    expect(g[0]!.options.map((o) => o.id)).toEqual(["3"]);
    expect(groupDiscOptions(items, "1972")).toHaveLength(2);
  });
});
