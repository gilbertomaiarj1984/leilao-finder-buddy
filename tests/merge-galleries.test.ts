import { describe, expect, test } from "bun:test";
import { mergeGalleries, stableGalleryOrder } from "../src/lib/leiloesbr-scrape.server";

const g = (code: string, name = code) => ({ code, name, count: null });

describe("mergeGalleries", () => {
  test("une sem repetir código e mantém a ordem da 1ª lista", () => {
    const merged = mergeGalleries([g("1"), g("2")], [g("2"), g("227", "Ana Mello Leiloeira")]);
    expect(merged.map((x) => x.code)).toEqual(["1", "2", "227"]);
  });

  test("lista vazia não atrapalha", () => {
    expect(mergeGalleries([], [g("9")]).map((x) => x.code)).toEqual(["9"]);
  });
});

describe("stableGalleryOrder", () => {
  test("une listas incompletas e ordena por código numérico (posição estável entre chamadas)", () => {
    const curta = [g("471", "Antig"), g("1185", "Acervo do Garimpeiro")];
    const cheia = [g("405", "Antigoporto"), g("471", "Antig"), g("99", "Outra")];
    const order = stableGalleryOrder(curta, cheia).map((x) => x.code);
    expect(order).toEqual(["99", "405", "471", "1185"]);
    // lista incompleta numa chamada seguinte não tira a casa da fila
    expect(stableGalleryOrder(cheia, curta).map((x) => x.code)).toEqual(order);
  });
});
