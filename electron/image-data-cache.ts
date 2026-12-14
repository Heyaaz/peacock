export class ImageDataUrlCache {
  private readonly entries = new Map<
    string,
    { dataUrl: string; bytes: number }
  >();
  private bytes = 0;

  constructor(
    private readonly maxBytes = 64 * 1024 * 1024,
    private readonly maxEntries = 64,
  ) {}

  get(blobId: string): string | undefined {
    const entry = this.entries.get(blobId);
    if (!entry) return undefined;
    this.entries.delete(blobId);
    this.entries.set(blobId, entry);
    return entry.dataUrl;
  }

  set(blobId: string, dataUrl: string): void {
    const previous = this.entries.get(blobId);
    if (previous) {
      this.bytes -= previous.bytes;
      this.entries.delete(blobId);
    }
    const bytes = Buffer.byteLength(dataUrl, "utf8");
    this.entries.set(blobId, { dataUrl, bytes });
    this.bytes += bytes;
    while (
      this.bytes > this.maxBytes ||
      this.entries.size > this.maxEntries
    ) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      const evicted = this.entries.get(oldest.value)!;
      this.entries.delete(oldest.value);
      this.bytes -= evicted.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get byteLength(): number {
    return this.bytes;
  }
}
