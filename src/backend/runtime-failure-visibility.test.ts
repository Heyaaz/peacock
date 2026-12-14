import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { MockAgentBackend } from "./mock-agent-backend";

const entrySource = readFileSync(
  path.join(import.meta.dirname, "../main.tsx"),
  "utf8",
);

function selectBackendBody(text: string): string {
  const start = text.indexOf("function selectBackend");
  expect(start).toBeGreaterThan(-1);
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open, index + 1);
    }
  }
  throw new Error("selectBackend body was not found");
}

function sendMessageBody(text: string): string {
  const source = ts.createSourceFile(
    "shell.tsx",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let body: ts.Block | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "sendMessage") {
      body = node.body;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!body) throw new Error("sendMessage body was not found");
  return body.getText(source);
}

describe("backend selection when GJC is unavailable", () => {
  it("never substitutes the mock backend for a failed connection", () => {
    const body = selectBackendBody(entrySource);
    expect(body.match(/new MockAgentBackend\(/gu)).toHaveLength(1);
    expect(body).not.toContain("getConnection");
    expect(body).not.toContain('"connected"');
    expect(body).not.toContain("'connected'");
  });

  it("keeps the explicit mock request working", () => {
    const body = selectBackendBody(entrySource);
    expect(body).toContain("backend");
    expect(body).toContain("mock");
    expect(body).toMatch(/new MockAgentBackend\(/u);
  });
});

describe("mock runtime identity", () => {
  it("announces that its data is fabricated", async () => {
    const backend = new MockAgentBackend();
    const connection = await backend.getConnection();

    expect(connection.backend).toBe("mock");
    expect(connection.label).toMatch(/mock/iu);
    expect(connection.detail).not.toBe("Local preview data");
    expect(connection.detail.length).toBeGreaterThan(10);

    backend.dispose();
  });
});

describe("shell rendering while the runtime is unreachable", () => {
  const shellSource = readFileSync(
    path.join(import.meta.dirname, "../app/shell.tsx"),
    "utf8",
  );

  const sendMessageSource = readFileSync(
    path.join(import.meta.dirname, "../app/use-send-message.ts"),
    "utf8",
  );

  it("gives the workspace to the failure instead of an empty session view", () => {
    expect(shellSource).toContain("runtimeUnavailable");
    expect(shellSource).toMatch(
      /connection\.state === "disconnected" \|\|\s*connection\.state === "error"/u,
    );
    expect(shellSource).toContain("workspace--offline");
    expect(shellSource).toContain("{connection.detail}");
  });

  it("offers recovery from that screen", () => {
    expect(shellSource).toContain("void reconnect()");
    expect(shellSource).toContain("backend.reconnect()");
  });

  it("renders the failure branch ahead of the session branch", () => {
    expect(shellSource).toContain('runtimeUnavailable && (!selectedSession || selectedSession.runtime === "gjc")');
    const offline = shellSource.indexOf("gjcOffline ? (");
    const selected = shellSource.indexOf("selectedSession ? (");
    expect(offline).toBeGreaterThan(-1);
    expect(selected).toBeGreaterThan(-1);
    expect(offline).toBeLessThan(selected);
  });

  it("surfaces delivery failures and rejects them for queue retention", () => {
    const body = sendMessageBody(sendMessageSource);
    expect(body).toContain("const result = await backend.sendMessage(");
    expect(body).toContain("return result;");
    expect(body).toContain("setAppError(humanErrorMessage(error));");
    expect(body).toMatch(
      /setAppError\(humanErrorMessage\(error\)\);[\s\S]*throw error;/u,
    );
    expect(body).not.toContain("return undefined");
    expect(shellSource).toContain("return current.sendMessage(session.id, input);");
  });
});
