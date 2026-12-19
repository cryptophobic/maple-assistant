import type { SessionEvent } from '../../shared/protocol.ts';
import { chunkEnd, repeats } from './chunking.ts';
import type { TranscriptLine } from './journal.ts';
import type { Llm, LlmMessage, LlmToolCall, Stt, Tool, Tts } from './ports.ts';

const MAX_TOOL_ROUNDS = 3;
// A model's native tool-call markup leaking into content. Spoken, it would be
// read out as words, so a sentence containing it is dropped.
const RAW_TOOL_CALL = /<\|[a-z_]+>|tool_call/;

export interface TurnNote {
  note: string;
  /** The conversation ends after this turn whether or not the model calls end_conversation. */
  end?: boolean;
}

export interface VoiceSessionConfig {
  systemPrompt: string;
  /** Spoken verbatim when the session starts; empty means the user speaks first. */
  openingLine: string;
  tools: Tool[];
  /** Token cap per LLM round. */
  maxReplyTokens: number;
  /**
   * A pre-synthesized «One moment.» (PCM, same format as speech), or null if
   * none is ready. Played when a turn starts with a tool call: the tool and the
   * second LLM round would otherwise be several seconds of silence.
   */
  ack?: () => Buffer | null;
  /**
   * A note for the model about the turn that is starting, given what the user
   * just said and the transcript so far (their line included). It is appended
   * to the user's message — the tail, so the cached prefix holds — and stays
   * in the history. For steps a small model will not reliably take from the
   * system prompt alone.
   */
  turnNote?: (userText: string, transcript: TranscriptLine[]) => TurnNote | undefined;
}

export interface VoiceSessionDeps {
  llm: Llm;
  stt: Stt;
  tts: Tts;
}

/** Where the session's output goes — the renderer, over IPC. */
export interface Transport {
  event(event: SessionEvent): void;
  audio(pcm: Buffer): void;
}

interface Turn {
  id: number;
  abort: AbortController;
  /** Sentences whose audio was sent — what the user has (or is about to have) heard. */
  spoken: string[];
  /** Tool calls that ran this turn, with their results, as history messages. */
  toolTrace: LlmMessage[];
}

/**
 * Has the LLM read the system prompt and tool schemas before the user's first
 * words arrive: cold, that prefix costs 4–9 s to the first token; cached, under
 * 1 s. Run at app start and again at session start (the prompt carries the date).
 */
export function warmUp(llm: Llm, systemPrompt: string, tools: Tool[]): void {
  const schemas = tools.map((t) => t.schema);
  llm
    .chatStream(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: 'Hi.' },
      ],
      { tools: schemas.length ? schemas : undefined, maxTokens: 1 },
      () => undefined,
    )
    .catch(() => undefined);
}

/** A plain yes to a question just asked. Anything hedged or negative is a no. */
function saysYes(text: string): boolean {
  if (/\b(no|nope|don'?t|do not|stop|cancel|wait|never|not)\b/i.test(text)) return false;
  return /\b(yes|yeah|yep|yup|sure|do it|go ahead|go for it|confirm|confirmed|please do|okay|ok|of course|absolutely|correct)\b/i.test(text);
}

function isAbort(e: unknown): boolean {
  return (e as Error)?.name === 'AbortError';
}

/**
 * Speaks a streamed reply sentence by sentence. TTS of sentence N runs while
 * the model is still generating N+1, and audio is sent in order — the first
 * sentence reaches the user long before the reply is finished.
 */
class SentenceSpeaker {
  private buffer = '';
  private chain: Promise<void> = Promise.resolve();
  private failure: unknown = null;
  /** Chunks queued by this speaker, counted as said before their audio is sent. */
  private readonly pending: string[] = [];
  private readonly session: VoiceSession;
  private readonly turn: Turn;

  constructor(session: VoiceSession, turn: Turn) {
    this.session = session;
    this.turn = turn;
  }

  push(delta: string): void {
    this.buffer += delta;
    let cut: number;
    // Only the very first chunk of a turn may be cut at a clause.
    while ((cut = chunkEnd(this.buffer, this.turn.spoken.length === 0 && this.pending.length === 0)) > 0) {
      this.enqueue(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut);
    }
  }

  /** Speaks whatever is left and resolves once every sentence's audio is sent. */
  async flush(): Promise<void> {
    this.enqueue(this.buffer);
    this.buffer = '';
    await this.chain;
    if (this.failure) throw this.failure;
  }

  private enqueue(raw: string): void {
    const sentence = raw.trim();
    // Punctuation alone is not speech; a bare number («2026.») is.
    if (!sentence || !/[\p{L}\p{N}]/u.test(sentence) || RAW_TOOL_CALL.test(sentence)) return;
    if (repeats(sentence, [...this.turn.spoken, ...this.pending])) return;
    this.pending.push(sentence);
    this.chain = this.chain.then(async () => {
      if (this.failure || this.turn.abort.signal.aborted) return;
      try {
        const pcm = await this.session.deps.tts.speak(sentence, this.turn.abort.signal);
        this.session.sendAudio(this.turn, pcm, sentence);
      } catch (e) {
        this.failure ??= e;
      }
    });
  }
}

/**
 * One conversation: user utterances in (WAV, one per turn, cut by the
 * renderer's VAD), agent speech out (PCM16, one frame per sentence).
 *
 * The history holds what was actually said aloud — a reply cut off by the user
 * is remembered as far as it got — plus the tool calls that ran. The calls
 * matter: shown a history in which it "opened Spotify" without calling
 * anything, the model stops calling tools (measured: 3 of 5 goodbyes then came
 * without end_conversation, each followed by 20 s of runaway generation).
 * System prompt and history are identical between turns, which is what LM
 * Studio's prefix cache needs: only the newest turn is re-processed.
 */
export class VoiceSession {
  readonly deps: VoiceSessionDeps;
  private readonly transport: Transport;
  private readonly config: VoiceSessionConfig;
  private readonly tools: Map<string, Tool>;
  private readonly history: LlmMessage[] = [];
  private readonly lines: TranscriptLine[] = [];
  private current: Turn | null = null;
  private turnSeq = 0;
  private utteranceSeq = 0;
  private pendingUserText: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private endRequested = false;
  /** Set with endRequested by a goodbye: the turn is over, no further LLM round. */
  private goodbyeSaid = false;
  private closed = false;
  /** What the user was asked to allow in the previous turn; their answer is this turn's words. */
  private awaitingConsent: string | null = null;

  constructor(transport: Transport, config: VoiceSessionConfig, deps: VoiceSessionDeps) {
    this.transport = transport;
    this.config = config;
    this.deps = deps;
    this.tools = new Map(config.tools.map((t) => [t.schema.function.name, t]));
  }

  start(): void {
    this.send({ type: 'ready', sampleRate: this.deps.tts.sampleRate });
    warmUp(this.deps.llm, this.config.systemPrompt, this.config.tools);
    if (this.config.openingLine) {
      this.queue = this.queue.then(() => this.speakFixed(this.config.openingLine));
    }
  }

  /** A complete user utterance. A new one always cuts off the agent. */
  handleUtterance(audio: Buffer): void {
    this.interrupt();
    const seq = ++this.utteranceSeq;
    this.queue = this.queue.then(() => this.processUtterance(audio, seq));
  }

  /** The renderer heard the user start talking over the agent. */
  interrupt(): void {
    const turn = this.current;
    if (!turn) return;
    turn.abort.abort();
    this.current = null;
    this.send({ type: 'interrupted', turnId: turn.id });
  }

  /** Everything said so far, in order — what a check-in is saved from. */
  transcript(): TranscriptLine[] {
    return [...this.lines];
  }

  /** Ends the conversation once the current turn has been spoken (the goodbye). */
  endAfterTurn(): void {
    this.endRequested = true;
    this.goodbyeSaid = true;
  }

  /**
   * Stops listening at once and ends the conversation after the assistant has
   * reported back. For a tool that starts sound the microphone would take for
   * the user (music): the report is spoken over it, so the mic must be shut
   * before the report, not after.
   */
  endAfterReply(): void {
    this.endRequested = true;
    this.send({ type: 'mute' });
  }

  close(): void {
    this.interrupt();
    this.closed = true;
  }

  sendAudio(turn: Turn, pcm: Buffer, sentence: string): void {
    // Checked synchronously right before sending: once interrupt() has run, no
    // frame of the cut-off turn leaves the brain.
    if (turn.abort.signal.aborted || this.closed) return;
    this.transport.audio(pcm);
    turn.spoken.push(sentence);
  }

  private async processUtterance(audio: Buffer, seq: number): Promise<void> {
    let text: string;
    try {
      text = await this.deps.stt.transcribe(audio);
    } catch (e) {
      this.fail(e);
      return;
    }
    if (text) this.pendingUserText.push(text);
    // The user kept talking: fold this into the newer utterance's turn instead
    // of answering a half-sentence that is about to be superseded.
    if (seq !== this.utteranceSeq || this.closed) return;
    const userText = this.pendingUserText.join(' ');
    this.pendingUserText = [];
    if (!userText) {
      // No speech in the clip (cough, noise): not a turn, but the renderer is
      // showing "thinking" and needs to be told nothing is coming.
      const turn = this.beginTurn();
      this.endTurn(turn);
      return;
    }
    this.send({ type: 'transcript', role: 'user', text: userText });
    await this.agentTurn(userText);
  }

  private beginTurn(): Turn {
    const turn: Turn = { id: ++this.turnSeq, abort: new AbortController(), spoken: [], toolTrace: [] };
    this.current = turn;
    this.send({ type: 'agent_start', turnId: turn.id });
    return turn;
  }

  /** Records what was actually said and done, and closes the turn (unless it was interrupted). */
  private endTurn(turn: Turn): void {
    const said = turn.spoken.join(' ').trim();
    this.history.push(...turn.toolTrace);
    if (said) {
      this.history.push({ role: 'assistant', content: said });
      this.send({ type: 'transcript', role: 'agent', text: said });
    } else if (turn.toolTrace.length) {
      // Only reachable when the user cut the turn off: a tool result must be
      // followed by an assistant message, and the model should know it never answered.
      this.history.push({ role: 'assistant', content: '(Interrupted by the user before saying anything.)' });
    }
    if (this.current !== turn) return;
    this.current = null;
    this.send({ type: 'agent_end', turnId: turn.id });
    if (this.endRequested) this.send({ type: 'end' });
  }

  private async speakFixed(text: string): Promise<void> {
    const turn = this.beginTurn();
    const speaker = new SentenceSpeaker(this, turn);
    speaker.push(text);
    try {
      await speaker.flush();
    } catch (e) {
      if (!isAbort(e)) this.fail(e);
    }
    this.endTurn(turn);
  }

  private async agentTurn(userText: string): Promise<void> {
    const turn = this.beginTurn();
    // Consent lasts one turn: the question was the last thing said, so this utterance is the answer.
    const allowed = this.awaitingConsent && saysYes(userText) ? this.awaitingConsent : null;
    this.awaitingConsent = null;
    const hint = this.config.turnNote?.(userText, this.transcript());
    if (hint?.end) this.endRequested = true;
    this.history.push({ role: 'user', content: hint ? `${userText}\n\n[${hint.note}]` : userText });
    const messages: LlmMessage[] = [{ role: 'system', content: this.config.systemPrompt }, ...this.history];
    const tools = this.config.tools.map((t) => t.schema);
    let acked = false;
    try {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        const speaker = new SentenceSpeaker(this, turn);
        const reply = await this.deps.llm.chatStream(
          messages,
          {
            // The last round offers no tools, which forces a spoken answer.
            tools: round < MAX_TOOL_ROUNDS && tools.length ? tools : undefined,
            maxTokens: this.config.maxReplyTokens,
            signal: turn.abort.signal,
          },
          (delta) => speaker.push(delta),
        );
        await speaker.flush();
        if (reply.toolCalls.length === 0) break;

        if (turn.spoken.length === 0 && !acked && reply.toolCalls.some((c) => !this.tools.get(c.function.name)?.quiet)) {
          const pcm = this.config.ack?.();
          if (pcm && !turn.abort.signal.aborted) this.transport.audio(pcm);
          acked = true;
        }
        messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.toolCalls });
        // In the history the call carries no text: everything said this turn
        // goes into the one assistant message that closes it.
        turn.toolTrace.push({ role: 'assistant', content: '', tool_calls: reply.toolCalls });
        for (const call of reply.toolCalls) {
          const result = await this.executeTool(call, allowed);
          turn.toolTrace.push({ role: 'tool', tool_call_id: call.id, content: result });
          if (turn.abort.signal.aborted) return this.endTurn(turn);
          messages.push({ role: 'tool', tool_call_id: call.id, content: this.withReminder(result, turn) });
        }
        // The goodbye has been said. Asked again, the model says it again.
        if (this.goodbyeSaid) break;
      }
      // A model that has seen itself call tools silently starts doing only
      // that; a turn must not end without a word.
      if (turn.spoken.length === 0 && turn.toolTrace.length) {
        const speaker = new SentenceSpeaker(this, turn);
        speaker.push(this.goodbyeSaid ? 'Goodbye.' : 'Done.');
        await speaker.flush();
      }
    } catch (e) {
      if (!isAbort(e)) this.fail(e);
    }
    this.endTurn(turn);
  }

  /**
   * A tool result with a reminder of what was already said this turn. Tool
   * results are the steering channel that arrives fresh at every step; without
   * the reminder a small model re-says its pre-tool sentence in the next round.
   */
  private withReminder(result: string, turn: Turn): string {
    const said = turn.spoken.join(' ').trim();
    return said
      ? `${result}\nAlready said aloud this turn: "${said}". Do not repeat it — add only what is new, or nothing.`
      : result;
  }

  private async executeTool(call: LlmToolCall, allowed: string | null): Promise<string> {
    const name = call.function.name;
    const tool = this.tools.get(name);
    if (!tool) return `ERROR: unknown tool "${name}"`;
    let params: Record<string, unknown>;
    try {
      params = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
    } catch {
      return `ERROR: arguments for ${name} are not valid JSON`;
    }
    try {
      const action = await tool.confirm?.(params);
      if (action && action !== allowed) {
        this.awaitingConsent = action;
        return `NOT DONE: this needs the user's permission first. Ask exactly: "Do you want me to ${action}?" and stop. Only when they answer yes, call ${name} again with the same arguments.`;
      }
      return await tool.run(params);
    } catch (e) {
      console.warn(`[session] tool ${name} failed: ${(e as Error).message}`);
      return `ERROR: ${name} failed: ${(e as Error).message}`;
    }
  }

  private fail(e: unknown): void {
    const message = (e as Error)?.message ?? String(e);
    console.error(`[session] ${message}`);
    this.send({ type: 'error', message });
  }

  private send(event: SessionEvent): void {
    if (event.type === 'transcript') this.lines.push({ role: event.role, text: event.text });
    if (!this.closed) this.transport.event(event);
  }
}
