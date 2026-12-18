import type { ChatOptions, Llm, LlmMessage, LlmReply, LlmToolCall } from '../brain/ports.ts';

const REQUEST_TIMEOUT_MS = 90_000;

export interface OpenAiLlmOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** "none" keeps Gemma from thinking for hundreds of tokens before it answers. */
  reasoningEffort?: string;
}

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
}

/** `/chat/completions` of any OpenAI-compatible server (LM Studio, Ollama, a hosted API). */
export class OpenAiLlm implements Llm {
  private readonly opts: OpenAiLlmOptions;

  constructor(opts: OpenAiLlmOptions) {
    this.opts = opts;
  }

  /** Throws when the server is unreachable — checked before a session starts. */
  async ping(): Promise<void> {
    const res = await fetch(`${this.opts.baseUrl}/models`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (!res?.ok) throw new Error(`The LLM server at ${this.opts.baseUrl} is not responding. Run: npm run llm`);
  }

  async chatStream(messages: LlmMessage[], opts: ChatOptions, onText: (delta: string) => void): Promise<LlmReply> {
    const startedAt = Date.now();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetch(`${this.opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.opts.model,
        messages,
        stream: true,
        ...(this.opts.reasoningEffort ? { reasoning_effort: this.opts.reasoningEffort } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.tools?.length ? { tools: opts.tools } : {}),
      }),
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`LLM ${res.status}: ${text.slice(0, 200)}`);
    }

    let content = '';
    let firstTokenMs: number | null = null;
    // Tool calls arrive as fragments keyed by index.
    const calls = new Map<number, LlmToolCall>();
    const decoder = new TextDecoder();
    let pending = '';
    for await (const value of res.body) {
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const data = line.trim();
        if (!data.startsWith('data:')) continue;
        const payload = data.slice(5).trim();
        if (payload === '[DONE]') continue;
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(payload) as StreamChunk;
        } catch {
          continue;
        }
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content) {
          firstTokenMs ??= Date.now() - startedAt;
          content += delta.content;
          onText(delta.content);
        }
        for (const part of delta?.tool_calls ?? []) {
          firstTokenMs ??= Date.now() - startedAt;
          const call = calls.get(part.index) ?? {
            id: part.id ?? `call_${part.index}`,
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.function.name += part.function.name;
          if (part.function?.arguments) call.function.arguments += part.function.arguments;
          calls.set(part.index, call);
        }
      }
    }
    const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    console.log(
      `[llm] first token ${firstTokenMs ?? '-'}ms, total ${Date.now() - startedAt}ms, ${content.length} chars` +
        (toolCalls.length ? `, tools: ${toolCalls.map((c) => c.function.name).join(', ')}` : ''),
    );
    return { content: content.trim(), toolCalls };
  }
}
