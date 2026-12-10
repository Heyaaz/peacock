import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "./agent-contract.js";
import {
  SESSION_DIGEST_TEXT_LIMIT,
  matchPreview,
  matchSessionDigest,
  orderSessionHits,
  searchTerms,
  sessionDigest,
  sessionSearchTerms,
  withoutSessionHits,
  type SessionDigest,
  type SessionSearchHit,
} from "./session-search.js";

const message = (id: string, role: "user" | "assistant", content: string): TranscriptItem => ({
  id,
  kind: "message",
  sessionId: "s1",
  role,
  content,
  createdAt: "",
});

const tool = (id: string): TranscriptItem =>
  ({ id, kind: "tool", sessionId: "s1", name: "bash", description: "run", status: "completed" }) as unknown as TranscriptItem;

const session = { id: "s1", title: "Release plan", workspace: "/work/peacock" };

describe("search terms", () => {
  it("splits a query into lowercased words and caps how many count", () => {
    expect(searchTerms("Fix the Login-bug_2")).toEqual(["fix", "the", "login-bug_2"]);
    expect(searchTerms("!! ??")).toEqual([]);
    expect(searchTerms(Array.from({ length: 20 }, (_, index) => `w${index}`).join(" "))).toHaveLength(12);
  });

  it("needs a word of two characters before sessions are searched", () => {
    expect(sessionSearchTerms("a")).toEqual([]);
    expect(sessionSearchTerms("  a  ")).toEqual([]);
    expect(sessionSearchTerms("a b")).toEqual([]);
    expect(sessionSearchTerms("ab")).toEqual(["ab"]);
    expect(sessionSearchTerms("코드")).toEqual(["코드"]);
    // the short word still has to be in the text, but the long one lets the search run
    expect(sessionSearchTerms("a bug")).toEqual(["a", "bug"]);
    // characters outside the BMP count once
    expect(sessionSearchTerms("𠮷")).toEqual([]);
  });
});

describe("sessionDigest", () => {
  it("keeps the user's first message and the last message, whoever said it", () => {
    const digest = sessionDigest(session, [
      message("a0", "assistant", "안녕하세요, 무엇을 도와드릴까요?"),
      message("u1", "user", "로그인 버그를 고쳐줘"),
      tool("t1"),
      message("a1", "assistant", "고쳤습니다"),
      message("u2", "user", "배포해줘"),
      message("a2", "assistant", "배포했습니다"),
    ]);
    expect(digest).toEqual({
      sessionId: "s1",
      title: "Release plan",
      workspace: "/work/peacock",
      firstMessage: { itemId: "u1", text: "로그인 버그를 고쳐줘" },
      lastMessage: { itemId: "a2", text: "배포했습니다" },
    });
  });

  it("skips rows that carry no text and leaves out what a session never had", () => {
    expect(sessionDigest(session, [tool("t1"), message("u1", "user", "  \n ")])).toEqual({
      sessionId: "s1",
      title: "Release plan",
      workspace: "/work/peacock",
    });
    const onlyReply = sessionDigest(session, [message("a1", "assistant", "hello")]);
    expect(onlyReply.firstMessage).toBeUndefined();
    expect(onlyReply.lastMessage).toEqual({ itemId: "a1", text: "hello" });
  });

  it("reads no more than the limit of a long message", () => {
    const digest = sessionDigest(session, [message("u1", "user", "x".repeat(SESSION_DIGEST_TEXT_LIMIT * 3))]);
    expect(digest.firstMessage?.text).toHaveLength(SESSION_DIGEST_TEXT_LIMIT);
  });
});

describe("matchPreview", () => {
  it("marks the match in the text's own spelling and keeps the words around it", () => {
    expect(matchPreview("Fix the Login bug", ["login"])).toEqual({
      before: "Fix the ",
      match: "Login",
      after: " bug",
    });
    expect(matchPreview("로그인 버그를 고쳐줘", ["버그"])).toEqual({
      before: "로그인 ",
      match: "버그",
      after: "를 고쳐줘",
    });
  });

  it("needs every word, and marks the earliest one", () => {
    expect(matchPreview("fix the login bug", ["login", "deploy"])).toBeUndefined();
    expect(matchPreview("fix the login bug", ["bug", "fix"])).toEqual({
      before: "",
      match: "fix",
      after: " the login bug",
    });
    expect(matchPreview("anything", [])).toBeUndefined();
  });

  it("flattens line breaks and cuts long text on both sides with an ellipsis", () => {
    const text = `${"앞".repeat(60)}\n\n찾는말\t${"뒤".repeat(200)}`;
    const preview = matchPreview(text, ["찾는말"])!;
    // 24 characters of lead-in, the line break having become one space
    expect(preview.before).toBe(`…${"앞".repeat(23)} `);
    expect(preview.match).toBe("찾는말");
    expect(preview.after).toBe(` ${"뒤".repeat(71)}…`);
    expect(preview.before + preview.match + preview.after).not.toMatch(/[\n\t]/u);
  });

  it("takes a term as plain text, not as a pattern", () => {
    expect(matchPreview("axb", ["a.b"])).toBeUndefined();
    expect(matchPreview("see a.b here", ["a.b"])?.match).toBe("a.b");
  });

  it("does not split an emoji when it cuts the text", () => {
    const text = `${"😀".repeat(30)} 찾기 ${"😀".repeat(60)}`;
    const preview = matchPreview(text, ["찾기"])!;
    const shown = preview.before + preview.match + preview.after;
    expect(shown).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u);
  });
});

describe("matchSessionDigest", () => {
  const digest: SessionDigest = {
    sessionId: "s1",
    title: "Release plan",
    workspace: "/work/peacock",
    firstMessage: { itemId: "u1", text: "Fix the login bug before the release" },
    lastMessage: { itemId: "a9", text: "The release is out" },
  };

  it("reports each place that matched, title first, and names the message to open", () => {
    const hits = matchSessionDigest(digest, ["release"]);
    expect(hits.map((hit) => hit.field)).toEqual(["title", "firstMessage", "lastMessage"]);
    expect(hits[0]).toEqual({
      sessionId: "s1",
      sessionTitle: "Release plan",
      workspace: "/work/peacock",
      field: "title",
      preview: { before: "", match: "Release", after: " plan" },
    });
    // a title names no message, so there is no itemId at all
    expect("itemId" in hits[0]!).toBe(false);
    expect(hits[1]).toMatchObject({ field: "firstMessage", itemId: "u1" });
    expect(hits[2]).toMatchObject({ field: "lastMessage", itemId: "a9" });
  });

  it("finds a session by one place only", () => {
    expect(matchSessionDigest(digest, ["login"]).map((hit) => hit.field)).toEqual(["firstMessage"]);
    expect(matchSessionDigest(digest, ["out"]).map((hit) => hit.field)).toEqual(["lastMessage"]);
    expect(matchSessionDigest(digest, ["nothing"])).toEqual([]);
  });

  it("wants all the words in one place, not spread over several", () => {
    // "plan" is in the title and "login" in the first message, but neither holds both
    expect(matchSessionDigest(digest, ["plan", "login"])).toEqual([]);
    expect(matchSessionDigest(digest, ["login", "bug"]).map((hit) => hit.field)).toEqual(["firstMessage"]);
  });

  it("does not find a session by its folder", () => {
    expect(matchSessionDigest(digest, ["peacock"])).toEqual([]);
  });

  it("reports a lone message once, as the first message", () => {
    const lone: SessionDigest = {
      ...digest,
      lastMessage: { itemId: "u1", text: "Fix the login bug before the release" },
    };
    expect(matchSessionDigest(lone, ["login"]).map((hit) => hit.field)).toEqual(["firstMessage"]);
  });
});

describe("listing hits", () => {
  const hit = (sessionId: string, field: SessionSearchHit["field"], itemId?: string): SessionSearchHit => ({
    sessionId,
    sessionTitle: sessionId,
    workspace: "/w",
    field,
    ...(itemId === undefined ? {} : { itemId }),
    preview: { before: "", match: "x", after: "" },
  });

  it("puts title matches ahead of message matches and keeps the session order within each", () => {
    const ordered = orderSessionHits([
      hit("a", "lastMessage", "1"),
      hit("b", "title"),
      hit("c", "firstMessage", "2"),
      hit("d", "title"),
      hit("e", "firstMessage", "3"),
    ]);
    expect(ordered.map((entry) => `${entry.sessionId}:${entry.field}`)).toEqual([
      "b:title",
      "d:title",
      "c:firstMessage",
      "e:firstMessage",
      "a:lastMessage",
    ]);
  });

  it("drops the transcript rows a session hit already shows", () => {
    const rows = [
      { sessionId: "a", itemId: "1" },
      { sessionId: "a", itemId: "2" },
      { sessionId: "b", itemId: "1" },
    ];
    expect(withoutSessionHits(rows, [hit("a", "firstMessage", "1"), hit("b", "title")])).toEqual([
      { sessionId: "a", itemId: "2" },
      { sessionId: "b", itemId: "1" },
    ]);
  });
});
