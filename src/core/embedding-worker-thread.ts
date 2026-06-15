/**
 * Worker thread that owns the local embedding model.
 * Receives {id, method, texts} messages, runs inference,
 * and posts {id, result} or {id, error} back.
 */

import { parentPort, workerData } from 'node:worker_threads';

interface Request {
  id: number;
  method: 'embed' | 'embedBatch';
  texts: string[];
}

let extractor: any = null;
let loadPromise: Promise<void> | null = null;

function ensureLoaded(): Promise<void> {
  if (extractor) return Promise.resolve();
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const { pipeline } = await import('@huggingface/transformers');
    extractor = await pipeline('feature-extraction', workerData.model, { dtype: 'fp32' });
    parentPort!.postMessage({ type: 'ready' });
  })();

  return loadPromise;
}

ensureLoaded().catch(err => {
  parentPort!.postMessage({ type: 'error', error: (err as Error).message });
});

parentPort!.on('message', async (msg: Request) => {
  try {
    await ensureLoaded();
    const result = await extractor(msg.texts, { pooling: 'mean', normalize: true });
    if (msg.method === 'embed') {
      parentPort!.postMessage({ id: msg.id, result: Array.from(result.data as Float32Array) });
    } else {
      parentPort!.postMessage({ id: msg.id, result: result.tolist() });
    }
  } catch (err) {
    parentPort!.postMessage({ id: msg.id, error: (err as Error).message });
  }
});
