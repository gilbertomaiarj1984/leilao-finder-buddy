/**
 * Caixa ÚNICA de IA: provedor + modelo juntos (Claude, Gemini e Groq, do mais barato ao mais caro,
 * com o preço de cada modelo — US$ por 1M de tokens entrada/saída). Escolher uma opção grava o
 * provedor padrão E o modelo daquele provedor em `app_state`; todo recurso do site (síncrono e
 * assíncrono) usa essa escolha. O modelo do OUTRO provedor continua valendo no failover por
 * quota. O componente cuida das queries/gravação sozinho (mesmas chaves de `queries.ts`), então
 * as telas só renderizam `<AiModelSelect />`.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Cpu, Sparkles } from "lucide-react";
import { toast } from "sonner";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  getAiMode,
  setAiMode,
  setAiProvider,
  setAiProviderWatched,
  setAnthropicModel,
  setGeminiModel,
} from "@/lib/ai.functions";
import {
  AI_MODEL_OPTIONS,
  AI_PROVIDER_LABELS,
  AI_PROVIDER_SHORT,
  AI_PROVIDERS,
  GROQ_DEFAULT_MODEL,
  isAnthropicModel,
  isGeminiModel,
  type AiProvider,
} from "@/lib/ai-provider";
import {
  queryKeys,
  useAiProviderQuery,
  useAiProviderWatchedQuery,
  useAnthropicModelQuery,
  useGeminiModelQuery,
} from "@/lib/queries";

/** Chave do item do Select: `provedor|modelo`. */
const keyOf = (provider: AiProvider, model: string) => `${provider}|${model}`;

export function AiModelSelect({ disabled, className }: { disabled?: boolean; className?: string }) {
  const queryClient = useQueryClient();
  const runSetProvider = useServerFn(setAiProvider);
  const runSetGemini = useServerFn(setGeminiModel);
  const runSetAnthropic = useServerFn(setAnthropicModel);
  const providerQuery = useAiProviderQuery();
  const geminiQuery = useGeminiModelQuery();
  const anthropicQuery = useAnthropicModelQuery();

  const provider: AiProvider = providerQuery.data ?? "anthropic";
  const model =
    provider === "groq"
      ? GROQ_DEFAULT_MODEL
      : provider === "gemini"
        ? (geminiQuery.data ?? "gemini-3.1-flash-lite")
        : (anthropicQuery.data ?? "claude-haiku-5-5");

  const onChange = (value: string) => {
    const [p, m] = value.split("|") as [AiProvider, string];
    const prevProvider = providerQuery.data;
    // Groq tem um único modelo (sem persistência de modelo): só o provedor é gravado.
    const modelKey =
      p === "gemini" ? queryKeys.geminiModel : p === "anthropic" ? queryKeys.anthropicModel : null;
    const prevModel = p === "gemini" ? geminiQuery.data : anthropicQuery.data;
    queryClient.setQueryData(queryKeys.aiProvider, p); // otimista
    if (modelKey) queryClient.setQueryData(modelKey, m);
    const saveModel =
      p === "groq"
        ? Promise.resolve()
        : p === "gemini" && isGeminiModel(m)
          ? runSetGemini({ data: { model: m } })
          : isAnthropicModel(m)
            ? runSetAnthropic({ data: { model: m } })
            : Promise.reject(new Error("Modelo de IA inválido"));
    void Promise.all([runSetProvider({ data: { provider: p } }), saveModel])
      .then(() => toast.success(`IA: ${AI_PROVIDER_SHORT[p]} · ${m}`))
      .catch((error: unknown) => {
        queryClient.setQueryData(queryKeys.aiProvider, prevProvider);
        if (modelKey) queryClient.setQueryData(modelKey, prevModel);
        toast.error((error as Error)?.message || "Não foi possível salvar a IA");
      });
  };

  return (
    <div
      className={`flex items-center gap-1.5 ${className ?? ""}`}
      title="IA e modelo usados por todo o site (síncrono e em background), com preço em US$ por 1M de tokens (entrada/saída). Troca automaticamente para o outro provedor se um ficar sem créditos."
    >
      <Cpu className="h-4 w-4 shrink-0 text-primary" />
      <Select value={keyOf(provider, model)} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger className="h-8 w-[230px] text-xs" aria-label="IA e modelo">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {AI_PROVIDERS.map((p) => (
            <SelectGroup key={p}>
              <SelectLabel>{AI_PROVIDER_LABELS[p]}</SelectLabel>
              {AI_MODEL_OPTIONS.filter((o) => o.provider === p).map((o) => (
                <SelectItem key={keyOf(o.provider, o.model)} value={keyOf(o.provider, o.model)}>
                  {AI_PROVIDER_SHORT[o.provider]} {o.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Valor do item "seguir a IA padrão" na caixa dos vigiados (Select não aceita string vazia). */
const FOLLOW_DEFAULT = "padrao";

/**
 * IA PRÓPRIA de vigiados + lances + "de olho" (cron e botão "Analisar vigiados"): um provedor à
 * parte ou "igual à padrão". O modelo de cada provedor segue o global escolhido em `AiModelSelect`.
 */
export function AiWatchedProviderSelect({
  disabled,
  className,
}: {
  disabled?: boolean;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const runSet = useServerFn(setAiProviderWatched);
  const query = useAiProviderWatchedQuery();
  const value = query.data ?? FOLLOW_DEFAULT;

  const onChange = (next: string) => {
    const prev = query.data ?? null;
    const provider = next === FOLLOW_DEFAULT ? null : (next as AiProvider);
    queryClient.setQueryData(queryKeys.aiProviderWatched, provider); // otimista
    void runSet({ data: { provider } })
      .then(() =>
        toast.success(
          provider
            ? `IA dos vigiados: ${AI_PROVIDER_SHORT[provider]}`
            : "Vigiados seguem a IA padrão",
        ),
      )
      .catch((error: unknown) => {
        queryClient.setQueryData(queryKeys.aiProviderWatched, prev);
        toast.error((error as Error)?.message || "Não foi possível salvar a IA dos vigiados");
      });
  };

  return (
    <div className={`flex items-center gap-1.5 ${className ?? ""}`}>
      <Cpu className="h-4 w-4 shrink-0 text-primary" />
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger className="h-8 w-[230px] text-xs" aria-label="IA dos vigiados">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={FOLLOW_DEFAULT}>Igual à IA padrão</SelectItem>
          {AI_PROVIDERS.map((p) => (
            <SelectItem key={p} value={p}>
              {AI_PROVIDER_LABELS[p]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

type AiMode = "off" | "all" | "watched";

const AI_MODE_TOASTS: Record<AiMode, string> = {
  off: "IA desligada — não gasta créditos automaticamente",
  all: "IA avaliando todos os lotes novos",
  watched: "IA avaliando só vigiados e com lance",
};

/**
 * Modo da avaliação AUTOMÁTICA por IA (cron): desligada, tudo ou só vigiados + lances. Controla o
 * gasto de créditos; a análise sob demanda (botões) funciona em qualquer modo. Fonte da verdade é
 * o servidor (`app_state.ai_mode`); a seleção é otimista.
 */
export function AiModeSelect({ disabled, className }: { disabled?: boolean; className?: string }) {
  const queryClient = useQueryClient();
  const fetchMode = useServerFn(getAiMode);
  const runSetMode = useServerFn(setAiMode);
  const modeQuery = useQuery({
    queryKey: queryKeys.aiMode,
    queryFn: () => fetchMode(),
    staleTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const mode: AiMode = modeQuery.data ?? "watched";

  const onChange = (next: string) => {
    const prev = modeQuery.data;
    queryClient.setQueryData(queryKeys.aiMode, next); // otimista
    void runSetMode({ data: { mode: next as AiMode } })
      .then(() => toast.success(AI_MODE_TOASTS[next as AiMode]))
      .catch((error: unknown) => {
        queryClient.setQueryData(queryKeys.aiMode, prev);
        toast.error((error as Error)?.message || "Não foi possível salvar o modo da IA");
      });
  };

  return (
    <div
      className={`flex items-center gap-1.5 ${className ?? ""}`}
      title="Modo da avaliação automática por IA (controla o gasto de créditos). A análise sob demanda, pelos botões nos dias/casas, funciona em qualquer modo."
    >
      <Sparkles className="h-4 w-4 shrink-0 text-primary" />
      <Select value={mode} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger className="h-8 w-[200px] text-xs" aria-label="Modo da IA">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="off">IA: desligada</SelectItem>
          <SelectItem value="all">IA: tudo</SelectItem>
          <SelectItem value="watched">IA: vigiados + lances</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
