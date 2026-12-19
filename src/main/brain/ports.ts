/**
 * The three seams of the voice loop. The local stack implements them over the
 * OpenAI-compatible HTTP APIs of LM Studio and services/audio; a hosted stack
 * (ElevenLabs, GCP) would be another set of adapters behind the same interfaces.
 */

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LlmTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface LlmReply {
  /** May be empty when the model answered with tool calls only. */
  content: string;
  toolCalls: LlmToolCall[];
}

export interface ChatOptions {
  tools?: LlmTool[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface Llm {
  /** One streamed completion round; `onText` gets content deltas as they arrive. */
  chatStream(messages: LlmMessage[], opts: ChatOptions, onText: (delta: string) => void): Promise<LlmReply>;
}

export interface Stt {
  /** Text of one utterance (a WAV file); empty when the clip holds no speech. */
  transcribe(wav: Buffer, signal?: AbortSignal): Promise<string>;
}

export interface Tts {
  /** PCM16 LE mono at this rate. */
  readonly sampleRate: number;
  speak(text: string, signal?: AbortSignal): Promise<Buffer>;
}

/** A tool the model may call. It runs in the main process, on the host. */
export interface Tool {
  schema: LlmTool;
  /** No "one moment" is played while this tool runs (it is instant, or ends the conversation). */
  quiet?: boolean;
  /**
   * For a tool whose effect cannot be foreseen or undone (it runs code, it
   * changes or deletes something): what it is about to do, as the words after
   * "Do you want me to …". The session then asks the user and runs the tool
   * only after they said yes — it does not trust the model to ask. null: this
   * call needs no permission (e.g. it will fail anyway).
   */
  confirm?(params: Record<string, unknown>): Promise<string | null>;
  /** The returned text goes back to the model as the tool result. */
  run(params: Record<string, unknown>): Promise<string>;
}

export function defineTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  run: Tool['run'],
  options: { quiet?: boolean; confirm?: Tool['confirm'] } = {},
): Tool {
  return {
    schema: { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } },
    run,
    ...options,
  };
}
