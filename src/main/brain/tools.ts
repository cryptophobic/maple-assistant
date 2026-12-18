import { appTools } from '../tools/apps.ts';
import { ideTools } from '../tools/ide.ts';
import { windowTools } from '../tools/windows.ts';
import { youtubeTools, type YoutubePlayer } from '../tools/youtube.ts';
import { defineTool, type Tool } from './ports.ts';

/**
 * Tools available in every conversation. The model is a local 12B: every tool
 * added here costs it accuracy on the others, so keep them few and their
 * parameters flat.
 */
export function buildTools(
  hooks: { endConversation(): void },
  /** From createSpotify(). Absent when no Spotify client ID is configured: the model is then not offered Spotify at all. */
  spotify?: Tool[],
  /** Absent without an API key (search needs one) or outside Electron (there is no window to play in). */
  youtube?: { apiKey: string; player: YoutubePlayer },
): Tool[] {
  return [
    ...appTools(),
    ...windowTools(),
    ...ideTools(),
    ...(spotify ?? []),
    ...(youtube ? youtubeTools(youtube) : []),
    defineTool(
      'end_conversation',
      'End the conversation. Call it when the user says goodbye or that they are done, together with your own short goodbye.',
      {},
      [],
      async () => {
        hooks.endConversation();
        return 'The conversation will close after your goodbye. Say nothing more.';
      },
      { quiet: true },
    ),
  ];
}
