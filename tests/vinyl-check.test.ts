import { describe, expect, test } from "bun:test";

import {
  isFlaggedNotVinyl,
  parseVinylCheck,
  selectLotsToVinylCheck,
  smallAuctionIds,
  verdictsAsExcluded,
} from "../src/lib/vinyl-check";

const mk = (id: string, idLeilao: string, image: string | null = "https://x/a.jpg") => ({
  id,
  idLeilao,
  title: `t${id}`,
  image,
});

describe("smallAuctionIds", () => {
  test("menos de 10 lotes é pequeno; 10 não é", () => {
    const lots = [
      ...Array.from({ length: 9 }, (_, i) => mk(`a${i}`, "A")),
      ...Array.from({ length: 10 }, (_, i) => mk(`b${i}`, "B")),
    ];
    const small = smallAuctionIds(lots);
    expect(small.has("A")).toBe(true);
    expect(small.has("B")).toBe(false);
  });
});

describe("selectLotsToVinylCheck", () => {
  const hash = (t: string) => `h:${t}`;
  test("só pregão pequeno, com capa, sem veredicto atual", () => {
    const lots = [mk("1", "A"), mk("2", "A", null), mk("3", "A"), mk("4", "A")];
    const rows = [
      { id: "3", title_hash: "h:t3" },
      { id: "4", title_hash: "h:antigo" },
    ];
    const got = selectLotsToVinylCheck(lots, rows, hash, 10).map((l) => l.id);
    expect(got).toEqual(["1", "4"]);
  });
  test("respeita limite e skip", () => {
    const lots = [mk("1", "A"), mk("2", "A"), mk("3", "A")];
    expect(selectLotsToVinylCheck(lots, [], hash, 1).map((l) => l.id)).toEqual(["1"]);
    expect(selectLotsToVinylCheck(lots, [], hash, 5, new Set(["1"])).map((l) => l.id)).toEqual([
      "2",
      "3",
    ]);
  });
});

describe("parseVinylCheck", () => {
  test("lê JSON válido", () => {
    expect(parseVinylCheck('{"is_vinyl": false, "confidence": "alta", "reason": "CD"}')).toEqual({
      is_vinyl: false,
      confidence: "alta",
      reason: "CD",
    });
  });
  test("aceita texto 'sim'/'não' e rejeita sem veredicto", () => {
    expect(parseVinylCheck('{"is_vinyl":"sim"}')?.is_vinyl).toBe(true);
    expect(parseVinylCheck('{"is_vinyl":"não"}')?.is_vinyl).toBe(false);
    expect(parseVinylCheck('{"reason":"x"}')).toBeNull();
    expect(parseVinylCheck("lixo")).toBeNull();
  });
});

describe("marcação e aprendizado", () => {
  test("baixa confiança não marca", () => {
    expect(isFlaggedNotVinyl({ is_vinyl: false, confidence: "baixa" })).toBe(false);
    expect(isFlaggedNotVinyl({ is_vinyl: false, confidence: "media" })).toBe(true);
    expect(isFlaggedNotVinyl({ is_vinyl: true, confidence: "alta" })).toBe(false);
  });
  test("verdictsAsExcluded usa o título e o motivo", () => {
    const got = verdictsAsExcluded(
      [
        { id: "1", reason: "CD" },
        { id: "2", reason: null },
      ],
      (id) => (id === "1" ? "CD Fulano Ao Vivo" : null),
    );
    expect(got).toEqual([{ title: "CD Fulano Ao Vivo", reason: "CD" }]);
  });
});
