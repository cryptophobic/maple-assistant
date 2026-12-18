import type { AssistantApi } from '../../shared/protocol.ts';

declare global {
  interface Window {
    assistant: AssistantApi;
  }
}
