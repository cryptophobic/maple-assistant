import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

const root = dirname(fileURLToPath(import.meta.url));

// Runtime assets the renderer loads by URL — the VAD's Silero model, AudioWorklet
// and onnxruntime WASM, and the Rive runtime's WASM. Copied out of node_modules
// into the (gitignored) public dir on every run, so the app serves them itself
// instead of pulling them from a CDN.
const RUNTIME_ASSETS: Record<string, string[]> = {
  vad: [
    'node_modules/@ricky0123/vad-web/dist/vad.worklet.bundle.min.js',
    'node_modules/@ricky0123/vad-web/dist/silero_vad_v5.onnx',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs',
  ],
  rive: ['node_modules/@rive-app/canvas/rive.wasm'],
};
for (const [dir, assets] of Object.entries(RUNTIME_ASSETS)) {
  const target = join(root, 'src/renderer/public', dir);
  mkdirSync(target, { recursive: true });
  for (const asset of assets) copyFileSync(join(root, asset), join(target, asset.split('/').pop()!));
}

export default defineConfig({
  main: {},
  preload: {},
  renderer: { plugins: [react()] },
});
