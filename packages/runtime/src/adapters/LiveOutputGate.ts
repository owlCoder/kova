const LIVE_FLUSH_INTERVAL_MS = 100;
const LIVE_MAX_EVENT_CHARACTERS = 4000;

export function safeSlice(text: string, length: number): string {
  if (length >= text.length) return text;
  let end = Math.max(0, length);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
  }
  return text.slice(0, end);
}

export class LiveOutputGate {
  private pending = '';
  private emitted = 0;
  private dropped = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private finished = false;

  constructor(
    private readonly sink: ((chunk: string) => void) | undefined,
    private readonly maxTotal: number,
  ) {}

  push(text: string): void {
    if (!this.sink || !text || this.finished) return;
    const budgetLeft = Math.max(0, this.maxTotal - this.emitted - this.pending.length);
    const kept = safeSlice(text, budgetLeft);
    this.pending += kept;
    this.dropped += Math.max(0, text.length - kept.length);

    if (this.pending && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, LIVE_FLUSH_INTERVAL_MS);
      this.timer.unref();
    }
  }

  private flush(): void {
    while (this.pending.length > 0) {
      const part = safeSlice(this.pending, LIVE_MAX_EVENT_CHARACTERS);
      if (!part) break;
      this.pending = this.pending.slice(part.length);
      this.emitted += part.length;
      this.sink?.(part);
    }
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.flush();
    if (this.dropped > 0) {
      this.sink?.(`\n[live output truncated: omitted ${this.dropped} characters]`);
    }
    this.dropped = 0;
  }
}
