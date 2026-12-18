const TIMEOUT_MS = 15_000;
const PROTOCOL_VERSION = '2025-06-18';

interface RpcResponse {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown };
  error?: { message: string };
}

export interface McpResult {
  isError: boolean;
  /** The concatenated text content. */
  text: string;
  structured: unknown;
}

/**
 * The little of MCP's streamable-HTTP transport that calling a tool takes:
 * initialize once, then `tools/call`. No SDK — the servers we talk to (JetBrains
 * IDEs on loopback) answer plain request/response.
 */
export class McpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpResult> {
    let response: RpcResponse;
    try {
      response = await this.request('tools/call', { name, arguments: args });
    } catch (e) {
      // The IDE was restarted: its session is gone. One fresh attempt.
      if (!this.sessionId) throw e;
      this.sessionId = null;
      response = await this.request('tools/call', { name, arguments: args });
    }
    if (response.error) throw new Error(response.error.message);
    const result = response.result ?? {};
    return {
      isError: result.isError ?? false,
      text: (result.content ?? []).map((c) => c.text ?? '').join('\n'),
      structured: result.structuredContent,
    };
  }

  private async request(method: string, params: unknown): Promise<RpcResponse> {
    if (!this.sessionId) await this.initialize();
    return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params });
  }

  private async initialize(): Promise<void> {
    await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'assistant', version: '0.1.0' } },
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  private async post(body: Record<string, unknown>): Promise<RpcResponse> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`MCP ${res.status} from ${this.url}`);
    this.sessionId = res.headers.get('mcp-session-id') ?? this.sessionId;
    const text = await res.text();
    if (!text.trim()) return {};
    // A server may answer as a one-event SSE stream instead of bare JSON.
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      const data = text
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .at(-1);
      return data ? (JSON.parse(data) as RpcResponse) : {};
    }
    return JSON.parse(text) as RpcResponse;
  }
}
