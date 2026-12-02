/**
 * Google Gemini behind the same interface as the Claude client, so the agent loop,
 * tools and stored history stay unchanged. Turned on with AI_PROVIDER=gemini.
 * Translates Anthropic-shaped messages/tools to generateContent and the reply back.
 */
import type { ClaudeLike } from "./claude";

export function geminiChatModel(): string {
  return process.env.GEMINI_CHAT_MODEL?.trim() || "gemini-3.5-flash-lite";
}

type Block = { type: string; [k: string]: any };

function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).join("\n");
  return JSON.stringify(content ?? "");
}

/** Anthropic messages -> Gemini contents. Thinking blocks are dropped; tool ids map to names. */
export function toGeminiContents(messages: { role: string; content: unknown }[]) {
  const names = new Map<string, string>();
  const contents: { role: string; parts: any[] }[] = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "model" : "user";
    const parts: any[] = [];
    if (typeof m.content === "string") parts.push({ text: m.content });
    else
      for (const b of (m.content as Block[]) ?? []) {
        if (b.type === "text" && b.text) parts.push({ text: b.text });
        else if (b.type === "tool_use") {
          names.set(b.id, b.name);
          parts.push({ functionCall: { name: b.name, args: b.input ?? {} }, ...(b.thought_signature ? { thoughtSignature: b.thought_signature } : {}) });
        } else if (b.type === "tool_result") {
          parts.push({
            functionResponse: {
              name: names.get(b.tool_use_id) ?? "tool",
              response: b.is_error ? { error: toText(b.content) } : { result: toText(b.content) },
            },
          });
        }
      }
    if (!parts.length) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

let counter = 0;

/** Gemini reply -> an Anthropic-shaped message the agent loop understands. */
export function fromGeminiResponse(json: any, model: string) {
  const cand = json?.candidates?.[0];
  const content: Block[] = [];
  for (const p of cand?.content?.parts ?? []) {
    if (p.thought) continue;
    if (p.functionCall) {
      content.push({
        type: "tool_use",
        id: `gem_${Date.now().toString(36)}_${counter++}`,
        name: p.functionCall.name,
        input: p.functionCall.args ?? {},
        ...(p.thoughtSignature ? { thought_signature: p.thoughtSignature } : {}),
      });
    } else if (typeof p.text === "string" && p.text) content.push({ type: "text", text: p.text });
  }
  const finish = cand?.finishReason ?? (json?.promptFeedback?.blockReason ? "SAFETY" : "STOP");
  const stop_reason = content.some((b) => b.type === "tool_use")
    ? "tool_use"
    : finish === "MAX_TOKENS"
      ? "max_tokens"
      : ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"].includes(finish)
        ? "refusal"
        : "end_turn";
  return { id: json?.responseId ?? "gemini", type: "message", role: "assistant", model, content, stop_reason };
}

export function getGemini(fetchImpl: typeof fetch = fetch): ClaudeLike {
  const key = process.env.GEMINI_API_KEY?.trim();
  return {
    beta: {
      messages: {
        async create(params: any) {
          const model = String(params.model || "").startsWith("gemini") ? params.model : geminiChatModel();
          const body = {
            systemInstruction: { parts: [{ text: typeof params.system === "string" ? params.system : toText(params.system) }] },
            contents: toGeminiContents(params.messages),
            tools: params.tools?.length
              ? [{ functionDeclarations: params.tools.map((t: any) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }]
              : undefined,
            generationConfig: { maxOutputTokens: 8192 } as any,
          };
          // Free tier is often busy (503/429): try the chosen model, then backups.
          const models = [model, ...(process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.1-flash-lite,gemini-3.8-flash").split(",").map((m) => m.trim()).filter((m) => m && m !== model)];
          let json: any = {};
          let lastError = "request failed";
          for (const m of models) {
            // Lite models answer fastest with minimal thinking; full Flash models need "low".
            body.generationConfig.thinkingConfig = { thinkingLevel: m.includes("lite") ? "minimal" : "low" };
            // A busy model can take 15 s just to refuse: give up on it after 12 s and try the next.
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), 12000);
            let res: Response;
            try {
              res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-goog-api-key": key ?? "" },
                body: JSON.stringify(body),
                signal: abort.signal,
              });
              json = await res.json().catch(() => ({}));
            } catch {
              lastError = `Gemini ${m} took too long`;
              continue;
            } finally {
              clearTimeout(timer);
            }
            if (res.ok) return fromGeminiResponse(json, m) as any;
            lastError = `Gemini ${res.status}: ${json?.error?.message ?? "request failed"}`;
            if (![429, 500, 503, 504].includes(res.status)) break;
          }
          throw new Error(lastError);
        },
      },
    },
  };
}
