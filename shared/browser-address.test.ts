import { describe, expect, it } from "vitest";
import { addressFromTyped, isSecureAddress } from "./browser-address.js";

describe("addressFromTyped", () => {
  it("sends words that are not an address to a search, encoded", () => {
    expect(addressFromTyped("react hooks")).toBe("https://www.google.com/search?q=react%20hooks");
    expect(addressFromTyped("  리액트 훅  ")).toBe(`https://www.google.com/search?q=${encodeURIComponent("리액트 훅")}`);
    expect(addressFromTyped("a&b=c?d#e")).toBe("https://www.google.com/search?q=a%26b%3Dc%3Fd%23e");
  });

  it("searches a single word and a dotted phrase that has spaces in it", () => {
    expect(addressFromTyped("react")).toBe("https://www.google.com/search?q=react");
    expect(addressFromTyped("react.js hooks")).toBe("https://www.google.com/search?q=react.js%20hooks");
  });

  it("puts https on a host that looks like one, keeping its port, path, query and fragment", () => {
    expect(addressFromTyped("example.com")).toBe("https://example.com");
    expect(addressFromTyped("example.com:8443/a/b?c=1#d")).toBe("https://example.com:8443/a/b?c=1#d");
    expect(addressFromTyped("192.168.0.5:3000")).toBe("https://192.168.0.5:3000");
    expect(addressFromTyped("[2001:db8::1]:8080/x")).toBe("https://[2001:db8::1]:8080/x");
  });

  it("treats a one-word machine name with a port as a host, not a search (devbox:3000)", () => {
    expect(addressFromTyped("devbox:3000")).toBe("https://devbox:3000");
    expect(addressFromTyped("my-mac:5173/app?x=1#top")).toBe("https://my-mac:5173/app?x=1#top");
    // a word with no port, or with something other than a port after the colon, is still a search
    expect(addressFromTyped("devbox")).toBe("https://www.google.com/search?q=devbox");
    expect(addressFromTyped("note:abc")).toBe("https://www.google.com/search?q=note%3Aabc");
    // spaces make it words again
    expect(addressFromTyped("devbox :3000")).toBe("https://www.google.com/search?q=devbox%20%3A3000");
  });

  it("puts http on this computer, where a dev server is rarely https", () => {
    expect(addressFromTyped("localhost")).toBe("http://localhost");
    expect(addressFromTyped("localhost:5173")).toBe("http://localhost:5173");
    expect(addressFromTyped("127.0.0.1:3000/app")).toBe("http://127.0.0.1:3000/app");
    expect(addressFromTyped("[::1]:3000")).toBe("http://[::1]:3000");
    expect(addressFromTyped("localhost?x=1")).toBe("http://localhost?x=1");
  });

  it("leaves an address that has a scheme as it is", () => {
    expect(addressFromTyped("https://terminal.dori.bot/#top")).toBe("https://terminal.dori.bot/#top");
    expect(addressFromTyped("http://localhost:5173/a b")).toBe("http://localhost:5173/a b");
    expect(addressFromTyped("file:///etc/passwd")).toBe("file:///etc/passwd");
  });

  it("does not turn a scheme that never takes slashes into a search", () => {
    expect(addressFromTyped("javascript:alert(1)")).toBe("javascript:alert(1)");
    expect(addressFromTyped("data:text/html,hi")).toBe("data:text/html,hi");
    expect(addressFromTyped("about:blank")).toBe("about:blank");
    expect(addressFromTyped("mailto:a@b.c")).toBe("mailto:a@b.c");
  });

  it("is nothing for nothing typed", () => {
    expect(addressFromTyped("")).toBeNull();
    expect(addressFromTyped("   ")).toBeNull();
  });

  it("gives the same address back when it is asked twice, as the renderer and the main process both ask", () => {
    for (const typed of ["react hooks", "example.com", "localhost:5173", "https://a.test/x?y=1"]) {
      const once = addressFromTyped(typed);
      expect(addressFromTyped(once!)).toBe(once);
    }
  });
});

describe("isSecureAddress", () => {
  it("is true only for https", () => {
    expect(isSecureAddress("https://example.com/")).toBe(true);
    expect(isSecureAddress("HTTPS://example.com/")).toBe(true);
    expect(isSecureAddress("http://example.com/")).toBe(false);
    expect(isSecureAddress("http://localhost:5173/https://x")).toBe(false);
    expect(isSecureAddress("about:blank")).toBe(false);
    expect(isSecureAddress("")).toBe(false);
  });
});
