import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import OpenAI from 'openai';
import { v4 as uuidv4 } from 'uuid';
import { logger } from './logger.js';
import type { IAsyncDatabase } from './async-database.js';
import { SyncDatabaseAdapter } from './async-database.js';

export interface VectorDocument {
  id: string;
  content: string;
  embedding: number[];
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface SearchResult {
  document: VectorDocument;
  score: number;
}

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  dimensions: number;
}

interface VectorRow {
  id: string;
  content: string;
  embedding: string;
  metadata: string | null;
  created_at: string;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;

  return dot / denom;
}

export class VectorStore {
  private db: IAsyncDatabase;

  constructor(dbOrPath: string | IAsyncDatabase) {
    if (typeof dbOrPath === 'string') {
      const raw = new Database(dbOrPath);
      raw.pragma('journal_mode = WAL');
      this.db = new SyncDatabaseAdapter(raw);
      logger.debug('vector-store', `Opened vector store at ${dbOrPath}`);
    } else {
      this.db = dbOrPath;
    }
  }

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        embedding TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL
      )
    `);
    logger.info('vector-store', 'Vectors table initialized');
  }

  async insert(doc: Omit<VectorDocument, 'createdAt'>): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO vectors (id, content, embedding, metadata, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      doc.id,
      doc.content,
      JSON.stringify(doc.embedding),
      doc.metadata ? JSON.stringify(doc.metadata) : null,
      new Date().toISOString(),
    );
    logger.debug('vector-store', `Inserted vector ${doc.id}`);
  }

  async search(queryEmbedding: number[], topK = 5, threshold = 0.0): Promise<SearchResult[]> {
    const rows = await this.db.all<VectorRow>('SELECT * FROM vectors');

    const scored: SearchResult[] = [];

    for (const row of rows) {
      const embedding: number[] = JSON.parse(row.embedding);
      const score = cosineSimilarity(queryEmbedding, embedding);

      if (score >= threshold) {
        scored.push({
          document: {
            id: row.id,
            content: row.content,
            embedding,
            metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
            createdAt: new Date(row.created_at),
          },
          score,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  async delete(id: string): Promise<void> {
    await this.db.run('DELETE FROM vectors WHERE id = ?', id);
    logger.debug('vector-store', `Deleted vector ${id}`);
  }

  async deleteByMetadata(field: string, value: string): Promise<number> {
    const rows = await this.db.all<{ id: string; metadata: string }>(
      'SELECT id, metadata FROM vectors WHERE metadata IS NOT NULL',
    );
    let deleted = 0;
    for (const row of rows) {
      try {
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        if (String(meta[field] ?? '') === value) {
          await this.db.run('DELETE FROM vectors WHERE id = ?', row.id);
          deleted++;
        }
      } catch { /* skip malformed metadata */ }
    }
    if (deleted > 0) {
      logger.debug('vector-store', `Deleted ${deleted} vectors where metadata.${field} = "${value}"`);
    }
    return deleted;
  }

  async count(): Promise<number> {
    const row = await this.db.get<{ cnt: number }>('SELECT COUNT(*) as cnt FROM vectors');
    return row?.cnt ?? 0;
  }

  async listAll(): Promise<VectorDocument[]> {
    const rows = await this.db.all<{
      id: string; content: string; metadata: string | null; created_at: string;
    }>('SELECT id, content, metadata, created_at FROM vectors ORDER BY created_at DESC');
    return rows.map(r => ({
      id: r.id,
      content: r.content,
      embedding: [],
      metadata: r.metadata ? JSON.parse(r.metadata) : undefined,
      createdAt: new Date(r.created_at),
    }));
  }

  async close(): Promise<void> {
    await this.db.close();
    logger.debug('vector-store', 'Vector store closed');
  }
}

/**
 * Hash-based local embedding provider for MVP use.
/**
 * Stub provider for processes that need an EmbeddingProvider instance
 * but never perform actual embedding (e.g. web-only service for progress tracking).
 */
export class NoopEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 384;
  async embed(): Promise<number[]> { return new Array(this.dimensions).fill(0); }
  async embedBatch(texts: string[]): Promise<number[][]> { return texts.map(() => new Array(this.dimensions).fill(0)); }
}

/**
 * Produces deterministic vectors without external API calls.
 * Swap to LocalEmbeddingProvider or OpenAIEmbeddingProvider for better results.
 */
export class SimpleEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 384;

  async embed(text: string): Promise<number[]> {
    const vector = new Float64Array(this.dimensions);
    const tokens = text.toLowerCase().replace(/[^\w\s]/g, '').split(/\s+/).filter(Boolean);

    for (const token of tokens) {
      const hash = this.hashToken(token);
      const idx = Math.abs(hash) % this.dimensions;
      const sign = hash > 0 ? 1 : -1;
      vector[idx] += sign;

      const idx2 = Math.abs(hash * 31) % this.dimensions;
      vector[idx2] += sign * 0.5;
    }

    return this.normalize(Array.from(vector));
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }

  private hashToken(token: string): number {
    let hash = 0;
    for (let i = 0; i < token.length; i++) {
      hash = ((hash << 5) - hash + token.charCodeAt(i)) | 0;
    }
    return hash;
  }

  private normalize(vector: number[]): number[] {
    let norm = 0;
    for (const v of vector) norm += v * v;
    norm = Math.sqrt(norm);
    if (norm === 0) return vector;
    return vector.map((v) => v / norm);
  }
}

/**
 * Local ML embedding provider using all-MiniLM-L6-v2 via @huggingface/transformers.
 * Produces 384-dimension vectors with real semantic understanding.
 * No external API needed — runs entirely on the local machine.
 */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 384;
  private extractor: any = null;
  private model: string;
  private initPromise: Promise<void> | null = null;

  constructor(model = 'Xenova/all-MiniLM-L6-v2') {
    this.model = model;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.extractor) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const { pipeline } = await import('@huggingface/transformers');
      logger.info('vector-store', `Loading local embedding model: ${this.model} (first run downloads ~80MB)`);
      this.extractor = await pipeline('feature-extraction', this.model, {
        dtype: 'fp32',
      });
      logger.info('vector-store', `Local embedding model loaded: ${this.model}`);
    })();

    return this.initPromise;
  }

  async embed(text: string): Promise<number[]> {
    await this.ensureLoaded();
    const result = await this.extractor([text], { pooling: 'mean', normalize: true });
    return Array.from(result.data as Float32Array);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    await this.ensureLoaded();
    const result = await this.extractor(texts, { pooling: 'mean', normalize: true });
    return result.tolist();
  }
}

/**
 * Worker-thread embedding provider.
 * Delegates inference to a background Worker so the main event loop stays free.
 */
export class WorkerEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 384;
  private worker: Worker;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private reqId = 0;
  private ready: Promise<void>;

  constructor(model = 'Xenova/all-MiniLM-L6-v2') {
    const workerPath = path.join(dirname(fileURLToPath(import.meta.url)), 'embedding-worker-thread.js');
    this.worker = new Worker(workerPath, { workerData: { model } });

    const READY_TIMEOUT_MS = 120_000;

    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Embedding worker did not become ready within ${READY_TIMEOUT_MS / 1000}s`));
      }, READY_TIMEOUT_MS);

      const onMessage = (msg: any) => {
        if (msg.type === 'ready') {
          clearTimeout(timeout);
          this.worker.off('message', onMessage);
          logger.info('vector-store', `Embedding worker ready (model: ${model})`);
          resolve();
          return;
        }
        if (msg.type === 'error') {
          clearTimeout(timeout);
          this.worker.off('message', onMessage);
          reject(new Error(`Embedding worker failed to load: ${msg.error}`));
          return;
        }
        this.handleResponse(msg);
      };
      this.worker.on('message', onMessage);
    });

    this.worker.on('message', (msg: any) => this.handleResponse(msg));
    this.worker.on('error', (err: Error) => {
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
    logger.info('vector-store', `Embedding worker thread started (model: ${model})`);
  }

  private handleResponse(msg: { id?: number; result?: unknown; error?: string }) {
    if (msg.id == null) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  }

  private send(method: string, texts: string[]): Promise<unknown> {
    const id = ++this.reqId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, texts });
    });
  }

  async embed(text: string): Promise<number[]> {
    await this.ready;
    return this.send('embed', [text]) as Promise<number[]>;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    await this.ready;
    return this.send('embedBatch', texts) as Promise<number[][]>;
  }

  async destroy(): Promise<void> {
    await this.worker.terminate();
    logger.info('vector-store', 'Embedding worker thread stopped');
  }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  private client: OpenAI;
  private model: string;
  readonly dimensions: number;

  constructor(apiKey: string, model = 'text-embedding-3-small') {
    this.client = new OpenAI({ apiKey });
    this.model = model;
    this.dimensions = model === 'text-embedding-3-large' ? 3072 : 1536;
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings.create({
      model: this.model,
      input: text,
    });
    return response.data[0].embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const response = await this.client.embeddings.create({
      model: this.model,
      input: texts,
    });
    return response.data
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
  }
}

/**
 * Embedding provider for OpenAI-compatible APIs (e.g. Ollama, LM Studio, vLLM).
 */
export class OpenAICompatEmbeddingProvider implements EmbeddingProvider {
  private baseUrl: string;
  private model: string;
  private apiKey: string;
  readonly dimensions: number;

  constructor(baseUrl: string, model: string, apiKey = '', dimensions = 384) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.apiKey = apiKey;
    this.dimensions = dimensions;
  }

  async embed(text: string): Promise<number[]> {
    const result = await this.callApi([text]);
    return result[0];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return this.callApi(texts);
  }

  private async callApi(input: string[]): Promise<number[][]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;

    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Embedding API error ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json() as { data: Array<{ index: number; embedding: number[] }> };
    return data.data
      .sort((a, b) => a.index - b.index)
      .map(d => d.embedding);
  }
}

export async function createVectorStore(workspacePath: string): Promise<VectorStore> {
  const dbPath = path.join(workspacePath, 'vector.db');
  const store = new VectorStore(dbPath);
  await store.initialize();
  return store;
}

export { uuidv4 as generateVectorId };
