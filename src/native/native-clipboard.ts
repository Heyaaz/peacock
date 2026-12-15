type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export function installNativeClipboard(target: Navigator, invokeNative: Invoke): void {
  const existing = target.clipboard;
  const originalWrite = existing?.writeText?.bind(existing);
  const originalRead = existing?.readText?.bind(existing);
  const writeText = async (text: string): Promise<void> => {
    try {
      await invokeNative<void>("native_clipboard_write", { text: String(text) });
    } catch (error) {
      if (!originalWrite) throw error;
      await originalWrite(text);
    }
  };
  const readText = async (): Promise<string> => {
    try {
      return await invokeNative<string>("native_clipboard_read");
    } catch (error) {
      if (!originalRead) throw error;
      return originalRead();
    }
  };
  if (existing) {
    Object.defineProperty(existing, "writeText", { value: writeText, configurable: true });
    Object.defineProperty(existing, "readText", { value: readText, configurable: true });
    return;
  }
  Object.defineProperty(target, "clipboard", { value: { writeText, readText }, configurable: true });
}
