/** Minimal streaming client for any OpenAI-compatible chat API (Gemini, Groq, OpenRouter). */
export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: unknown; }
export interface Message {
  role: "system" | "user" | "assistant" | "tool"; content: string | null;
  tool_calls?: ToolCall[]; tool_call_id?: string;
}
export interface ToolDef { type: "function"; function: { name: string; description: string; parameters: unknown }; }
export interface Completion { content: string; toolCalls: ToolCall[]; usage: { input: number; output: number }; }
export type Llm = (messages: Message[], tools: ToolDef[], onText?: (t: string) => void) => Promise<Completion>;

export function llmFromEnv(env = process.env): Llm | null {
  const key = env.LLM_API_KEY;
  if (!key) return null;
  const base = (env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, "");
  const model = env.LLM_MODEL;
  if (!model) throw new Error("LLM_MODEL must be set when LLM_API_KEY is set");

  return async (messages, tools, onText) => {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model, messages, tools, temperature: 0.2, stream: true, stream_options: { include_usage: true } }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) break;
      const body = (await res.text()).slice(0, 300);
      if (attempt >= 3 || (res.status !== 429 && res.status < 500)) throw new Error(`LLM ${res.status}: ${body}`);
      const wait = Number(res.headers.get("retry-after")) || 2 ** attempt * 3;
      await new Promise((r) => setTimeout(r, Math.min(wait, 30) * 1000));
    }
    const out: Completion = { content: "", toolCalls: [], usage: { input: 0, output: 0 } };
    const byIndex = new Map<number, ToolCall>();
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const l of lines) {
        const data = l.startsWith("data:") ? l.slice(5).trim() : "";
        if (!data || data === "[DONE]") continue;
        const j = JSON.parse(data);
        if (j.usage) out.usage = { input: j.usage.prompt_tokens ?? 0, output: j.usage.completion_tokens ?? 0 };
        const d = j.choices?.[0]?.delta;
        if (!d) continue;
        if (d.content) { out.content += d.content; onText?.(d.content); }
        for (const t of d.tool_calls ?? []) {
          // Some providers omit index and send each call whole.
          const i = t.index ?? (t.id ? byIndex.size : byIndex.size - 1);
          const call = byIndex.get(i) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
          if (t.id) call.id = t.id;
          if (t.function?.name) call.function.name = t.function.name;
          if (t.function?.arguments) call.function.arguments += t.function.arguments;
          if (t.extra_content) call.extra_content = t.extra_content; // Gemini thought signatures must be echoed back
          byIndex.set(i, call);
        }
      }
    }
    out.toolCalls = [...byIndex.values()].map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
    return out;
  };
}
