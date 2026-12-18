/**
 * End-to-end check of the brain against the real audio server and LLM, without
 * a microphone: each line is synthesized, fed in as a user utterance, and the
 * turn's timings are printed. Run: node scripts/smoke.ts ["a line" ...]
 * With --checkin first, the lines are spoken into a daily check-in and the
 * journal entry is written to JOURNAL_DIR (default ~/assistant-journal).
 */
import { OpenAiAudio } from '../src/main/adapters/openai-audio.ts';
import { OpenAiLlm } from '../src/main/adapters/openai-llm.ts';
import { Acks } from '../src/main/brain/acks.ts';
import { CHECKIN_OPENING, checkinNote, checkinPrompt, saveCheckin } from '../src/main/brain/checkin.ts';
import { Journal } from '../src/main/brain/journal.ts';
import { systemPrompt } from '../src/main/brain/prompt.ts';
import { buildTools } from '../src/main/brain/tools.ts';
import { VoiceSession } from '../src/main/brain/voice-session.ts';
import { loadConfig } from '../src/main/config.ts';
import { createSpotify } from '../src/main/tools/spotify/tools.ts';

const config = loadConfig(process.cwd());
const audio = new OpenAiAudio(config.audio);
const llm = new OpenAiLlm(config.llm);
const lines = process.argv.slice(2);
const checkin = lines[0] === '--checkin';
if (checkin) lines.shift();
const journal = new Journal(config.checkin.journalDir);
if (lines.length === 0) lines.push('Hi! What can you do?', 'What day is it today?', 'Thanks, that is all. Bye!');

/** A 16 kHz WAV of `text`, standing in for the microphone. */
async function utterance(text: string): Promise<Buffer> {
  const res = await fetch(`${config.audio.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: text, voice: 'am_michael', response_format: 'wav' }),
  });
  return Buffer.from(await res.arrayBuffer());
}

const acks = new Acks(audio);
await acks.prepare();

const spotify = config.spotify ? createSpotify(config.spotify, { musicStarted: () => session.endAfterReply() }) : null;

// There is no window here, so the YouTube player only reports what it was asked to show.
const youtube = config.youtubeApiKey
  ? {
      apiKey: config.youtubeApiKey,
      channel: config.youtubeChannel,
      player: {
        play: async (id: string) => (console.log(`  (video ${id} would play)`), true),
        control: async (action: string) => (console.log(`  (video: ${action})`), true),
      },
    }
  : undefined;

let sentAt = 0;
let firstAudioAt = 0;
let done: () => void = () => undefined;
let ended = false;

const session: VoiceSession = new VoiceSession(
  {
    event: (e) => {
      if (e.type === 'transcript') console.log(`  ${e.role}: ${e.text}`);
      if (e.type === 'error') console.log(`  ERROR: ${e.message}`);
      if (e.type === 'mute') console.log('  (microphone muted)');
      if (e.type === 'end') ended = true;
      if (e.type === 'agent_end') done();
    },
    audio: () => {
      firstAudioAt ||= Date.now();
    },
  },
  {
    systemPrompt: checkin ? checkinPrompt(new Date(), await journal.latest(), (await journal.followUps()).filter((f) => !f.done)) : systemPrompt(new Date()),
    openingLine: checkin ? CHECKIN_OPENING : '',
    turnNote: checkin ? checkinNote : undefined,
    tools: buildTools({ endConversation: () => session.endAfterTurn() }, checkin ? undefined : spotify?.tools, youtube).filter(
      (t) => !checkin || t.schema.function.name === 'end_conversation',
    ),
    maxReplyTokens: config.maxReplyTokens,
    ack: acks.next,
  },
  { llm, stt: audio, tts: audio },
);

await llm.ping();
const opened = new Promise<void>((resolve) => (done = resolve));
session.start();
if (checkin) await opened;
for (const line of lines) {
  if (ended) break;
  const wav = await utterance(line);
  const finished = new Promise<void>((resolve) => (done = resolve));
  sentAt = Date.now();
  firstAudioAt = 0;
  session.handleUtterance(wav);
  await finished;
  console.log(`  → first audio after ${firstAudioAt ? firstAudioAt - sentAt : '-'} ms, turn ${Date.now() - sentAt} ms\n`);
}
console.log(ended ? 'conversation ended by the assistant' : 'conversation still open');
if (checkin) console.log(`journal entry: ${await saveCheckin(llm, journal, session.transcript(), new Date())}`);
