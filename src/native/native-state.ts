export interface NativeSession {
  id: string;
  cwd: string;
  model: string | null;
}

export type NativeEvent =
  | { kind: "frame"; sessionId: string; frame: unknown }
  | { kind: "stderr"; sessionId: string; text: string }
  | { kind: "exited"; sessionId: string; code: number | null };

function textField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function modelName(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const model = value as Record<string, unknown>;
  return textField(model, "name") ?? textField(model, "id");
}

export function parseNativeEvents(raw: unknown): NativeEvent[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const value = raw as Record<string, unknown>;
  const kind = textField(value, "kind");
  const sessionId = textField(value, "sessionId");
  if (!kind || !sessionId) return [];
  if (kind === "frames") {
    if (!Array.isArray(value.frames)) return [];
    return value.frames.map((frame) => ({ kind: "frame", sessionId, frame }));
  }
  const single = parseNativeEvent(raw);
  return single ? [single] : [];
}

export function parseNativeEvent(raw: unknown): NativeEvent | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const kind = textField(value, "kind");
  const sessionId = textField(value, "sessionId");
  if (!kind || !sessionId) return null;
  if (kind === "frame") return { kind, sessionId, frame: value.frame };
  if (kind === "stderr") {
    const text = textField(value, "text");
    return text === null ? null : { kind, sessionId, text };
  }
  if (kind === "exited") {
    const code = typeof value.code === "number" && Number.isFinite(value.code) ? value.code : null;
    return { kind, sessionId, code };
  }
  return null;
}

export function parseNativeSession(raw: unknown): NativeSession | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = textField(value, "id");
  if (!id) return null;
  const cwd = textField(value, "cwd") ?? "";
  const model = modelName(value.model);
  return { id, cwd, model };
}
