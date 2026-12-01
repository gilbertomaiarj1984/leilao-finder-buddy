/**
 * Login por código de 6 dígitos enviado ao e-mail cadastrado (alternativa ao Google, para
 * computadores onde a conta Google não abre). Lógica PURA (sem I/O), testável: o estado vive
 * em memória no servidor (`auth.server.ts`); o app roda em uma única instância.
 */

export const CODE_TTL_MS = 10 * 60 * 1000; // validade do código
export const MAX_ATTEMPTS = 5; // erros por código antes de invalidá-lo
export const RESEND_COOLDOWN_MS = 60 * 1000; // espera mínima entre envios
export const SEND_WINDOW_MS = 60 * 60 * 1000;
export const MAX_SENDS_PER_WINDOW = 5; // envios por hora

export type PendingCode = {
  codeHash: string;
  nonceHash: string;
  exp: number;
  attempts: number;
};

export type SendLimiter = { sentAt: number[] };

/** Código de 6 dígitos (com zeros à esquerda) a partir de um inteiro aleatório de 32 bits. */
export function codeFromRandom(n: number): string {
  return String(n % 1_000_000).padStart(6, "0");
}

/** Mantém só os dígitos (o usuário pode colar "123 456"). */
export function normalizeCode(input: string): string {
  return input.replace(/\D/g, "");
}

type SendDecision =
  { ok: true } | { ok: false; reason: "cooldown" | "limit"; retryAfterSec: number };

/** Decide se pode enviar um novo código agora; grava o envio em `limiter` quando permite. */
export function checkSendAllowed(limiter: SendLimiter, now: number): SendDecision {
  limiter.sentAt = limiter.sentAt.filter((t) => now - t < SEND_WINDOW_MS);
  const last = limiter.sentAt[limiter.sentAt.length - 1];
  if (last !== undefined && now - last < RESEND_COOLDOWN_MS) {
    return {
      ok: false,
      reason: "cooldown",
      retryAfterSec: Math.ceil((RESEND_COOLDOWN_MS - (now - last)) / 1000),
    };
  }
  if (limiter.sentAt.length >= MAX_SENDS_PER_WINDOW) {
    const oldest = limiter.sentAt[0] ?? now;
    return {
      ok: false,
      reason: "limit",
      retryAfterSec: Math.ceil((SEND_WINDOW_MS - (now - oldest)) / 1000),
    };
  }
  limiter.sentAt.push(now);
  return { ok: true };
}

type VerifyResult = { ok: true } | { ok: false; reason: "none" | "expired" | "too_many" | "wrong" };

/**
 * Confere o código. `codeHash`/`nonceHash` são os hashes do que o usuário enviou. Conta erros e
 * invalida o código ao estourar `MAX_ATTEMPTS`; um acerto não pode ser reutilizado (quem chama
 * apaga o pendente). `equal` deve ser comparação em tempo constante.
 */
export function verifyPending(
  pending: PendingCode | null,
  input: { codeHash: string; nonceHash: string },
  now: number,
  equal: (a: string, b: string) => boolean,
): VerifyResult {
  if (!pending) return { ok: false, reason: "none" };
  if (now > pending.exp) return { ok: false, reason: "expired" };
  if (pending.attempts >= MAX_ATTEMPTS) return { ok: false, reason: "too_many" };
  // Código e cookie precisam bater juntos: quem não pediu o código neste navegador não entra.
  const okNonce = equal(pending.nonceHash, input.nonceHash);
  const okCode = equal(pending.codeHash, input.codeHash);
  if (okNonce && okCode) return { ok: true };
  pending.attempts += 1;
  return { ok: false, reason: pending.attempts >= MAX_ATTEMPTS ? "too_many" : "wrong" };
}

/**
 * O `Origin` de um POST do próprio site tem que ser o endereço PÚBLICO. Atrás do Caddy o servidor
 * vê a URL interna (`http://app:3000`), então comparar só com `request.url` recusava tudo (v0.207.1).
 * `allowed` = origens aceitas: a da requisição, `PUBLIC_BASE_URL` e o host/proto repassados pelo proxy.
 */
export function isAllowedOrigin(
  origin: string | null,
  allowed: (string | null | undefined)[],
): boolean {
  if (!origin) return true; // fetch same-origin sem Origin (e clientes não-navegador; o cookie é SameSite=Lax)
  const norm = (v: string) => v.replace(/\/$/, "").toLowerCase();
  return allowed.some((a) => Boolean(a) && norm(a as string) === norm(origin));
}
