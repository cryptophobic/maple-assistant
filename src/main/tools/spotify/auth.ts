import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { run } from '../macos.ts';

const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing';
const LOGIN_TIMEOUT_MS = 180_000;
/** Refresh this long before the hour is up, so a request never goes out with a token about to die. */
const EXPIRY_MARGIN_MS = 60_000;

export interface SpotifyAuthOptions {
  clientId: string;
  /** Must be registered in the Spotify dashboard exactly; loopback must be 127.0.0.1, not localhost. */
  redirectUri: string;
  /** Where the tokens are kept. Defaults to the app's own support folder, outside the repository. */
  tokenFile?: string;
}

interface StoredToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

export class NotConnectedError extends Error {}

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/**
 * Authorization Code with PKCE: no client secret, which suits an app whose
 * source and config sit on the user's disk. The refresh token is kept in a
 * 0600 file; Spotify expires it 180 days after the user approved, and
 * refreshing does not extend that, so a login is needed about twice a year.
 */
export class SpotifyAuth {
  private token: StoredToken | null = null;
  private loaded = false;
  private refreshing: Promise<string> | null = null;
  private login: Promise<void> | null = null;
  private readonly opts: SpotifyAuthOptions;
  private readonly tokenFile: string;

  constructor(opts: SpotifyAuthOptions) {
    this.opts = opts;
    this.tokenFile = opts.tokenFile ?? join(homedir(), 'Library/Application Support/assistant/spotify-token.json');
  }

  /** A valid access token, refreshed if needed. Throws NotConnectedError when the user has to log in. */
  async accessToken(): Promise<string> {
    await this.load();
    if (!this.token) throw new NotConnectedError('Spotify is not connected');
    if (Date.now() < this.token.expiresAt - EXPIRY_MARGIN_MS) return this.token.accessToken;
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  /** Forget the access token so the next call refreshes — for a 401 on a token we thought was good. */
  invalidate(): void {
    if (this.token) this.token.expiresAt = 0;
  }

  /**
   * Opens the Spotify consent page in the browser and resolves once the user
   * has approved. Safe to call while a login is already waiting.
   */
  startLogin(): Promise<void> {
    this.login ??= this.runLogin().finally(() => (this.login = null));
    return this.login;
  }

  private async runLogin(): Promise<void> {
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(16));
    const redirect = new URL(this.opts.redirectUri);

    const code = await new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', this.opts.redirectUri);
        if (url.pathname !== redirect.pathname) {
          res.writeHead(404).end();
          return;
        }
        const got = url.searchParams.get('code');
        const ok = got && url.searchParams.get('state') === state;
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          ok
            ? '<h2>Spotify is connected.</h2><p>You can close this tab and go back to the assistant.</p>'
            : `<h2>Spotify login failed.</h2><p>${url.searchParams.get('error') ?? 'The response did not match the request.'}</p>`,
        );
        clearTimeout(timer);
        server.close();
        if (ok) resolve(got);
        else reject(new Error(`Spotify login failed: ${url.searchParams.get('error') ?? 'state mismatch'}`));
      });
      const timer = setTimeout(() => {
        server.close();
        reject(new Error('Spotify login timed out'));
      }, LOGIN_TIMEOUT_MS);
      server.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.listen(Number(redirect.port), redirect.hostname, () => {
        const authorize = new URL(AUTHORIZE_URL);
        authorize.search = new URLSearchParams({
          client_id: this.opts.clientId,
          response_type: 'code',
          redirect_uri: this.opts.redirectUri,
          state,
          scope: SCOPES,
          code_challenge_method: 'S256',
          code_challenge: challenge,
        }).toString();
        run('open', [authorize.toString()]).catch(reject);
      });
    });

    await this.store(
      await this.tokenRequest({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.opts.redirectUri,
        code_verifier: verifier,
      }),
    );
  }

  private async refresh(): Promise<string> {
    const current = this.token!;
    let response: TokenResponse;
    try {
      response = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: current.refreshToken });
    } catch (e) {
      // invalid_grant: the refresh token is expired or revoked. Anything else
      // (offline, 5xx) is temporary and must not throw the login away.
      if (/invalid_grant/.test((e as Error).message)) {
        this.token = null;
        throw new NotConnectedError('Spotify login has expired');
      }
      throw e;
    }
    await this.store(response, current.refreshToken);
    return this.token!.accessToken;
  }

  private async tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.opts.clientId }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Spotify token ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as TokenResponse;
  }

  /** A refresh response may omit refresh_token: then the one we have stays valid. */
  private async store(response: TokenResponse, previousRefreshToken?: string): Promise<void> {
    const refreshToken = response.refresh_token ?? previousRefreshToken;
    if (!refreshToken) throw new Error('Spotify returned no refresh token');
    this.token = {
      accessToken: response.access_token,
      refreshToken,
      expiresAt: Date.now() + response.expires_in * 1000,
    };
    await mkdir(dirname(this.tokenFile), { recursive: true });
    await writeFile(this.tokenFile, JSON.stringify(this.token), { mode: 0o600 });
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.token = JSON.parse(await readFile(this.tokenFile, 'utf8')) as StoredToken;
    } catch {
      this.token = null;
    }
  }
}
