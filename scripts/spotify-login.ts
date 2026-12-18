/** Connects the assistant to a Spotify account: opens the consent page and waits for approval. */
import { loadConfig } from '../src/main/config.ts';
import { SpotifyAuth } from '../src/main/tools/spotify/auth.ts';

const config = loadConfig(process.cwd());
if (!config.spotify) throw new Error('SPOTIFY_CLIENT_ID is not set in .env');
console.log('Approve the request in the browser window that just opened …');
await new SpotifyAuth(config.spotify).startLogin();
console.log('Spotify is connected.');
