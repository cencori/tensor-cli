import type { ThinkingPhase } from "../hooks/useThinkingWord";
import type { ChatMessage } from "../server/Models";

type PipeKind = "sync" | "stream";

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  isRetryable?: (err: unknown) => boolean;
}
export interface AgentPipelineContext extends PipelineContext {
  priorMessages: ChatMessage[];
  contextMessages: ChatMessage[];
  isPlanMode: boolean;
  completedActions: string[];
  interrupted?: React.RefObject<boolean>;
  updateThinkingWord?: (thinking?: ThinkingPhase) => void;
}
const defaultIsRetryable = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return /internal_error|rate_limit|timeout|5\d{2}/i.test(msg);
};

async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { retries = 3, baseDelayMs = 500, isRetryable = defaultIsRetryable } = opts;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !isRetryable(err)) throw err;
      const delay = baseDelayMs * 2 ** attempt + Math.random() * 100;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export interface PipelineContext {
  taskDescription: string;
  modelId: string;
  result: string;
  escalate: boolean;
}

export interface Pipe<TContext extends PipelineContext> {
  readonly name: string;
  execute(ctx: TContext): Promise<void> | AsyncGenerator<{ delta: string }, void, void>;
  readonly kind: PipeKind;
}

interface SyncPipe<TContext extends PipelineContext> extends Pipe<TContext> {
  kind: "sync";
  execute(ctx: TContext): Promise<void>;
}

interface StreamPipe<TContext extends PipelineContext> extends Pipe<TContext> {
  kind: "stream";
  execute(ctx: TContext): AsyncGenerator<{ delta: string }, void, void>;
}

export interface InitPipelineContext extends PipelineContext {
  allPaths: string[];
  selectedFiles: string[];
  dump: string;
}

abstract class BasePipe<TContext extends PipelineContext> implements SyncPipe<TContext> {
  abstract readonly name: string;
  protected abstract run(ctx: TContext): Promise<void>;
  readonly kind = "sync" as const;
  protected retryOptions?: RetryOptions;

  async execute(ctx: TContext): Promise<void> {
    try {
      if (this.retryOptions) {
        await withRetry(() => this.run(ctx), this.retryOptions);
      } else {
        await this.run(ctx);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Pipe "${this.name}" failed: ${msg}`);
    }
  }
}

export class FunctionPipe<TContext extends PipelineContext> extends BasePipe<TContext> {
  constructor(
    public readonly name: string,
    private readonly fn: (ctx: TContext) => Promise<void>,
    retryOptions?: RetryOptions,
  ) {
    super();
    this.retryOptions = retryOptions;
  }
  protected async run(ctx: TContext): Promise<void> {
    await this.fn(ctx);
  }
}

export class StreamingFunctionPipe<TContext extends PipelineContext>
  implements StreamPipe<TContext>
{
  readonly kind = "stream" as const;
  constructor(
    public readonly name: string,
    private readonly fn: (ctx: TContext) => AsyncGenerator<{ delta: string }, void, void>,
    private readonly retryOptions?: RetryOptions,
  ) {}

  async *execute(ctx: TContext): AsyncGenerator<{ delta: string }, void, void> {
    const {
      retries = 0,
      baseDelayMs = 500,
      isRetryable = defaultIsRetryable,
    } = this.retryOptions ?? {};
    let attempt = 0;
    while (true) {
      let hasYielded = false;
      try {
        const bucket: { delta: string }[] = [];
        let flushing = false;

        const _flushBucket = async function* () {
          while (bucket.length > 0 || flushing) {
            const batch = bucket.splice(0, bucket.length);
            for (const item of batch) {
              yield item;
            }
            if (bucket.length === 0 && !flushing) break;
            await new Promise((resolve) => setTimeout(resolve, 8));
          }
        };

        flushing = true;
        const consumer = (async () => {
          try {
            for await (const chunk of this.fn(ctx)) {
              hasYielded = true;
              bucket.push(chunk);
            }
          } finally {
            flushing = false;
          }
        })();

        while (flushing || bucket.length > 0) {
          if (bucket.length > 0) {
            const batch = bucket.splice(0, bucket.length);
            for (const item of batch) {
              yield item;
            }
          } else {
            await new Promise((resolve) => setTimeout(resolve, 8));
          }
        }
        await consumer;
        return;
      } catch (err) {
        if (hasYielded || attempt >= retries || !isRetryable(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Pipe "${this.name}" failed: ${msg}`, { cause: err });
        }
        attempt++;
        await new Promise((r) =>
          setTimeout(r, baseDelayMs * 2 ** (attempt - 1) + Math.random() * 100),
        );
      }
    }
  }
}

export class Pipeline<TContext extends PipelineContext> {
  constructor(
    public readonly name: string,
    private readonly pipes: Array<SyncPipe<TContext> | StreamPipe<TContext>>,
  ) {}
  async *run(ctx: TContext): AsyncGenerator<{ delta: string; pipeName?: string }, void, void> {
    for (const pipe of this.pipes) {
      if (pipe.kind === "stream") {
        yield* pipe.execute(ctx); // TypeScript now knows this returns AsyncGenerator, via the kind check
      } else {
        await pipe.execute(ctx); // TypeScript knows this returns Promise<void>, same way
      }
      yield { delta: "", pipeName: pipe.name };
      if (ctx.escalate) return;
    }
  }
}
