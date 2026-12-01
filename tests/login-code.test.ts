import { describe, expect, test } from "bun:test";

import {
  checkSendAllowed,
  codeFromRandom,
  isAllowedOrigin,
  MAX_ATTEMPTS,
  MAX_SENDS_PER_WINDOW,
  normalizeCode,
  RESEND_COOLDOWN_MS,
  SEND_WINDOW_MS,
  verifyPending,
  type PendingCode,
} from "@/lib/login-code";

const eq = (a: string, b: string) => a === b;
const mk = (): PendingCode => ({ codeHash: "c", nonceHash: "n", exp: 1000, attempts: 0 });

describe("codeFromRandom / normalizeCode", () => {
  test("sempre 6 dígitos, com zeros à esquerda", () => {
    expect(codeFromRandom(7)).toBe("000007");
    expect(codeFromRandom(1_234_567)).toBe("234567");
  });
  test("normalizeCode tira espaços e traços", () => {
    expect(normalizeCode(" 123 456\n")).toBe("123456");
    expect(normalizeCode("12-34-56")).toBe("123456");
  });
});

describe("checkSendAllowed", () => {
  test("recusa reenvio dentro do intervalo mínimo", () => {
    const l = { sentAt: [] as number[] };
    expect(checkSendAllowed(l, 0).ok).toBe(true);
    const r = checkSendAllowed(l, 10_000);
    expect(r).toMatchObject({ ok: false, reason: "cooldown" });
  });
  test("limita envios por hora e libera depois da janela", () => {
    const l = { sentAt: [] as number[] };
    for (let i = 0; i < MAX_SENDS_PER_WINDOW; i++) {
      expect(checkSendAllowed(l, i * RESEND_COOLDOWN_MS).ok).toBe(true);
    }
    const t = MAX_SENDS_PER_WINDOW * RESEND_COOLDOWN_MS;
    expect(checkSendAllowed(l, t)).toMatchObject({ ok: false, reason: "limit" });
    expect(checkSendAllowed(l, SEND_WINDOW_MS + RESEND_COOLDOWN_MS).ok).toBe(true);
  });
});

describe("verifyPending", () => {
  test("acerta com código e cookie certos", () => {
    expect(verifyPending(mk(), { codeHash: "c", nonceHash: "n" }, 1, eq)).toEqual({ ok: true });
  });
  test("sem pendente ou expirado", () => {
    expect(verifyPending(null, { codeHash: "c", nonceHash: "n" }, 1, eq)).toEqual({
      ok: false,
      reason: "none",
    });
    expect(verifyPending(mk(), { codeHash: "c", nonceHash: "n" }, 1001, eq)).toEqual({
      ok: false,
      reason: "expired",
    });
  });
  test("código certo mas cookie de outro navegador não entra", () => {
    expect(verifyPending(mk(), { codeHash: "c", nonceHash: "x" }, 1, eq).ok).toBe(false);
  });
  test("invalida após erros demais, mesmo com o código certo depois", () => {
    const p = mk();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      verifyPending(p, { codeHash: "errado", nonceHash: "n" }, 1, eq);
    }
    expect(verifyPending(p, { codeHash: "c", nonceHash: "n" }, 1, eq)).toEqual({
      ok: false,
      reason: "too_many",
    });
  });
});

describe("isAllowedOrigin", () => {
  const allowed = ["http://app:3000", "https://garimpo.example.com/", null, undefined];
  test("aceita a origem pública mesmo com URL interna diferente", () => {
    expect(isAllowedOrigin("https://garimpo.example.com", allowed)).toBe(true);
  });
  test("sem Origin passa; origem de outro site não", () => {
    expect(isAllowedOrigin(null, allowed)).toBe(true);
    expect(isAllowedOrigin("https://evil.example.org", allowed)).toBe(false);
  });
});
