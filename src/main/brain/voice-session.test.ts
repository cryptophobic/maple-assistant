import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionEvent } from '../../shared/protocol.ts';
import { defineTool, type Llm, type LlmMessage, type LlmReply, type Tool } from './ports.ts';
import { VoiceSession, type VoiceSessionConfig } from './voice-session.ts';

/** One scripted LLM round: text to stream, then optional tool calls. */
type Round = { text?: string; tools?: string[]; hang?: boolean };

function harness(
  rounds: Round[],
  tools: Tool[] = [],
  transcripts: string[] = ['hello there'],
  extra: Partial<VoiceSessionConfig> = {},
) {
  const events: SessionEvent[] = [];
  const spoken: string[] = [];
  const requests: LlmMessage[][] = [];
  const llm: Llm = {
    async chatStream(messages, opts, onText): Promise<LlmReply> {
      if (opts.maxTokens === 1) return { content: '', toolCalls: [] }; // the session's cache warm-up
      requests.push(structuredClone(messages));
      const round = rounds.shift() ?? {};
      if (round.hang) {
        await new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        });
      }
      for (const word of (round.text ?? '').split(/(?<= )/)) onText(word);
      return {
        content: round.text ?? '',
        toolCalls: (round.tools ?? []).map((name, i) => ({
          id: `c${i}`,
          type: 'function',
          function: { name, arguments: '{}' },
        })),
      };
    },
  };
  const session = new VoiceSession(
    { event: (e) => events.push(e), audio: (pcm) => spoken.push(pcm.toString()) },
    { systemPrompt: 'SYSTEM', openingLine: '', tools, maxReplyTokens: 100, ack: () => Buffer.from('<ack>'), ...extra },
    {
      llm,
      stt: { transcribe: async () => transcripts.shift() ?? '' },
      // "Audio" is the sentence itself, so the test can read what was spoken.
      tts: { sampleRate: 24_000, speak: async (text) => Buffer.from(text) },
    },
  );
  const settled = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return { session, events, spoken, requests, settled };
}

const types = (events: SessionEvent[]) => events.map((e) => e.type);

test('a turn is transcribed, answered sentence by sentence, and recorded', async () => {
  const h = harness([{ text: 'Hello! It is nice to hear from you today. How can I help?' }]);
  h.session.start();
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.deepEqual(h.spoken, ['Hello! It is nice to hear from you today.', 'How can I help?']);
  assert.deepEqual(types(h.events), ['ready', 'transcript', 'agent_start', 'transcript', 'agent_end']);
  assert.deepEqual(h.requests[0], [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'hello there' },
  ]);
});

test('a chunk that is only a number is still spoken', async () => {
  const h = harness([{ text: 'Today is Friday, December 18, 2026.' }]);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.deepEqual(h.spoken, ['Today is Friday, December 18,', '2026.']);
});

test('an empty clip is not a turn, but still releases the renderer', async () => {
  const h = harness([], [], ['']);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.equal(h.requests.length, 0);
  assert.deepEqual(types(h.events), ['agent_start', 'agent_end']);
});

test('a tool result goes back to the model, and a re-said sentence is dropped', async () => {
  let ran = 0;
  const tool = defineTool('do_it', 'Does it.', {}, [], async () => {
    ran++;
    return 'done';
  });
  const h = harness(
    [
      { text: 'Sure, doing that for you now.', tools: ['do_it'] },
      { text: 'Sure, doing that for you now. It is finished.' },
    ],
    [tool],
  );
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.equal(ran, 1);
  // Speech had already started when the tool was called, so no «one moment».
  assert.deepEqual(h.spoken, ['Sure, doing that for you now.', 'It is finished.']);
  const toolMessage = h.requests[1]!.at(-1)!;
  assert.equal(toolMessage.role, 'tool');
  assert.match(toolMessage.content, /^done\nAlready said aloud this turn: "Sure, doing that for you now\."/);
});

test('a turn that opens with a tool call plays an ack, and the call stays in the history', async () => {
  const tool = defineTool('do_it', 'Does it.', {}, [], async () => 'done');
  const h = harness([{ tools: ['do_it'] }, { text: 'It is finished.' }, { text: 'You are welcome.' }], [tool], ['do it', 'thanks']);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.deepEqual(h.spoken, ['<ack>', 'It is finished.', 'You are welcome.']);
  // The next turn sees the call and its bare result — without it the model stops calling tools.
  assert.deepEqual(h.requests[2], [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'do it' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'do_it', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c0', content: 'done' },
    { role: 'assistant', content: 'It is finished.' },
    { role: 'user', content: 'thanks' },
  ]);
});

test('a turn of tool calls and no words still says something', async () => {
  const tool = defineTool('do_it', 'Does it.', {}, [], async () => 'done');
  const quiet = defineTool('end_conversation', 'Ends.', {}, [], async () => (h2.session.endAfterTurn(), 'ok'), { quiet: true });
  const h = harness([{ tools: ['do_it'] }, {}], [tool]);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();
  assert.deepEqual(h.spoken, ['<ack>', 'Done.']);

  // A silent end_conversation: no ack (the tool is quiet), but a goodbye.
  const h2 = harness([{ tools: ['end_conversation'] }], [quiet]);
  h2.session.handleUtterance(Buffer.from('wav'));
  await h2.settled();
  assert.deepEqual(h2.spoken, ['Goodbye.']);
  assert.equal(h2.events.at(-1)?.type, 'end');
});

test('end_conversation closes the session after the goodbye', async () => {
  const end = defineTool('end_conversation', 'Ends.', {}, [], async () => {
    h.session.endAfterTurn();
    return 'ok';
  });
  const h = harness([{ text: 'Goodbye, talk to you later!', tools: ['end_conversation'] }, { text: 'Bye again.' }], [end]);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  // No second round: asked again after the tool, the model says goodbye again.
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.spoken, ['Goodbye, talk to you later!']);
  assert.deepEqual(types(h.events).slice(-2), ['agent_end', 'end']);
});

test('a tool that starts music mutes the mic at once, lets the reply through, then ends', async () => {
  const play = defineTool('play', 'Plays.', {}, [], async () => (h.session.endAfterReply(), 'playing'));
  const h = harness([{ tools: ['play'] }, { text: 'Playing your music now.' }], [play]);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  // Unlike a goodbye, the second round runs: the user is told what is playing.
  assert.deepEqual(h.spoken, ['<ack>', 'Playing your music now.']);
  const order = types(h.events);
  assert.ok(order.indexOf('mute') < order.lastIndexOf('transcript'), 'muted before the reply');
  assert.deepEqual(order.slice(-2), ['agent_end', 'end']);
});

test('a turn note reaches the model after the user\'s words, and can end the conversation', async () => {
  const h = harness([{ text: 'All noted.' }], [], undefined, { turnNote: () => ({ note: 'End now.', end: true }) });
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.match(String(h.requests[0]!.at(-1)!.content), /\n\n\[End now\.\]$/);
  // The transcript is what was said, without the note.
  assert.ok(h.session.transcript().every((l) => !l.text.includes('End now')));
  assert.equal(types(h.events).at(-1), 'end');
});

test('a tool that needs permission runs only after the user says yes to the question', async () => {
  const ran: string[] = [];
  const deploy = defineTool('deploy', 'Deploys.', {}, [], async () => (ran.push('deploy'), 'deployed'), {
    confirm: async () => 'deploy to production',
  });
  const rounds = (): Round[] => [{ tools: ['deploy'] }, { text: 'Do you want me to deploy to production?' }];
  const after: Round[] = [{ tools: ['deploy'] }, { text: 'Deployed.' }];

  // Asked, answered no: nothing runs, and the model trying again is asked again.
  const no = harness([...rounds(), ...rounds()], [deploy], ['deploy it', 'no, wait']);
  no.session.handleUtterance(Buffer.from('wav'));
  await no.settled();
  assert.match(String(no.requests[1]!.at(-1)!.content), /^NOT DONE: .*"Do you want me to deploy to production\?"/);
  no.session.handleUtterance(Buffer.from('wav'));
  await no.settled();
  assert.deepEqual(ran, []);

  // Asked, answered yes: it runs. The model calling it twice in the first turn would not have helped.
  const yes = harness([{ tools: ['deploy', 'deploy'] }, { text: 'Do you want me to deploy?' }, ...after], [deploy], ['deploy it', 'yes, go ahead']);
  yes.session.handleUtterance(Buffer.from('wav'));
  await yes.settled();
  assert.deepEqual(ran, []);
  yes.session.handleUtterance(Buffer.from('wav'));
  await yes.settled();
  assert.deepEqual(ran, ['deploy']);

  // The yes is spent: a later call needs a new one.
  const later = harness([...rounds(), ...after, { text: 'Sure.' }, ...rounds()], [deploy], ['deploy it', 'yes', 'thanks', 'yes deploy again']);
  ran.length = 0;
  for (let i = 0; i < 4; i++) {
    later.session.handleUtterance(Buffer.from('wav'));
    await later.settled();
  }
  assert.deepEqual(ran, ['deploy']);
});

test('barge-in aborts the turn, and the next turn remembers only what was heard', async () => {
  const h = harness([{ hang: true }, { text: 'Second answer, as requested.' }], [], ['first question', 'second question']);
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();
  h.session.handleUtterance(Buffer.from('wav'));
  await h.settled();

  assert.deepEqual(h.spoken, ['Second answer, as requested.']);
  assert.ok(types(h.events).includes('interrupted'));
  assert.deepEqual(h.requests[1], [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'first question' },
    { role: 'user', content: 'second question' },
  ]);
});
