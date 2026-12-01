import { createFileRoute } from "@tanstack/react-router";
import { Disc3 } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Entrar — Garimpo de Vinil" },
      {
        name: "description",
        content: "Acesso restrito ao Garimpo de Vinil: entre com a conta Google autorizada.",
      },
      { property: "og:title", content: "Entrar — Garimpo de Vinil" },
      {
        property: "og:description",
        content: "Acesso restrito: apenas a conta Google cadastrada nas casas de leilão.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: AuthPage,
});

// O login em si é uma navegação de página inteira para /api/auth/google/start
// (tratado direto em server.ts, fora das server functions — ver auth.server.ts),
// que redireciona pro Google e volta em /api/auth/google/callback com a sessão
// já em cookie. Não há mais PKCE/exchange no cliente (era feito pelo supabase-js).
const CODE_ERRORS: Record<string, string> = {
  email_off: "O envio de e-mail não está configurado no servidor.",
  send_failed: "Não consegui enviar o e-mail. Tente de novo em instantes.",
  cooldown: "Aguarde um minuto antes de pedir outro código.",
  limit: "Muitos pedidos de código. Tente novamente mais tarde.",
  wrong: "Código incorreto.",
  expired: "O código expirou. Peça um novo.",
  too_many: "Muitos erros. Peça um novo código.",
  none: "Peça um código primeiro.",
};

async function postJson(path: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { ok: boolean; error?: string };
  } catch {
    return { ok: false, error: "send_failed" };
  }
}

function CodeLogin() {
  const [step, setStep] = useState<"idle" | "sent">("idle");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    setMsg(null);
    const r = await postJson("/api/auth/code/request", {});
    setBusy(false);
    if (r.ok) setStep("sent");
    else setMsg(CODE_ERRORS[r.error ?? ""] ?? "Não foi possível enviar o código.");
  }

  async function verify() {
    setBusy(true);
    setMsg(null);
    const r = await postJson("/api/auth/code/verify", { code });
    if (r.ok) {
      window.location.href = "/";
      return;
    }
    setBusy(false);
    setMsg(CODE_ERRORS[r.error ?? ""] ?? "Código incorreto.");
  }

  return (
    <div className="mt-6 border-t border-border pt-6">
      {step === "idle" ? (
        <Button variant="outline" className="w-full" disabled={busy} onClick={() => void send()}>
          Entrar com código por e-mail
        </Button>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void verify();
          }}
        >
          <p className="text-sm text-muted-foreground">
            Enviamos um código de 6 dígitos para o e-mail cadastrado.
          </p>
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="000000"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="text-center text-lg tracking-[0.4em]"
          />
          <Button type="submit" className="w-full" disabled={busy || code.length < 6}>
            Entrar
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void send()}
          >
            Enviar outro código
          </Button>
        </form>
      )}
      {msg ? <p className="mt-3 text-sm text-destructive">{msg}</p> : null}
    </div>
  );
}

function AuthPage() {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const err = url.searchParams.get("error");
    if (err) {
      setError("Não foi possível entrar com o Google. Tente novamente.");
      window.history.replaceState({}, "", url.pathname);
    }
  }, []);

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-8 text-center">
        <Disc3 className="mx-auto h-10 w-10 text-primary" />
        <p className="mt-4 text-xs uppercase tracking-[0.35em] text-primary">LeilõesBR</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-foreground">Garimpo de Vinil</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Acesso restrito. Entre com a conta Google do mesmo e-mail cadastrado nas casas de leilão.
        </p>
        <Button
          className="mt-6 w-full"
          onClick={() => {
            window.location.href = "/api/auth/google/start";
          }}
        >
          Entrar com Google
        </Button>
        {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
        <CodeLogin />
      </div>
    </main>
  );
}
