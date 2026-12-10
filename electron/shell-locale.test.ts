import { afterEach, describe, expect, it } from "vitest";
import {
  FALLBACK_UTF8_LOCALE,
  hasLocale,
  setShellAppLocale,
  utf8LocaleName,
  withUtf8Locale,
} from "./shell-locale.js";

afterEach(() => setShellAppLocale(undefined));

describe("utf8LocaleName", () => {
  it("names a UTF-8 locale for what Electron reports as the app's locale", () => {
    expect(utf8LocaleName("ko")).toBe("ko_KR.UTF-8");
    expect(utf8LocaleName("ko-KR")).toBe("ko_KR.UTF-8");
    expect(utf8LocaleName("en-US")).toBe("en_US.UTF-8");
    expect(utf8LocaleName("en-GB")).toBe("en_GB.UTF-8");
    expect(utf8LocaleName("en")).toBe("en_US.UTF-8");
    expect(utf8LocaleName("ja")).toBe("ja_JP.UTF-8");
    expect(utf8LocaleName("de-de")).toBe("de_DE.UTF-8");
    expect(utf8LocaleName("pt-PT")).toBe("pt_PT.UTF-8");
    expect(utf8LocaleName("fr_CA")).toBe("fr_CA.UTF-8");
  });

  it("takes the region of a script-tagged name, or a language's own when it has none", () => {
    expect(utf8LocaleName("zh-Hans-CN")).toBe("zh_CN.UTF-8");
    expect(utf8LocaleName("zh-Hant-TW")).toBe("zh_TW.UTF-8");
    expect(utf8LocaleName("zh-Hant")).toBe("zh_TW.UTF-8");
    expect(utf8LocaleName("zh-Hans")).toBe("zh_CN.UTF-8");
    expect(utf8LocaleName("zh")).toBe("zh_CN.UTF-8");
  });

  it("falls back to en_US.UTF-8 for a name that is no locale, or no language it knows", () => {
    for (const name of [undefined, null, "", "  ", "C", "POSIX", "x", "123", "tlh", "qq"]) {
      expect(utf8LocaleName(name), String(name)).toBe(FALLBACK_UTF8_LOCALE);
    }
    expect(FALLBACK_UTF8_LOCALE).toBe("en_US.UTF-8");
    // a numeric region (Latin American Spanish) is no locale name: the language's own region
    expect(utf8LocaleName("es-419")).toBe("es_ES.UTF-8");
  });
});

describe("hasLocale", () => {
  it("is true when any of LANG, LC_ALL and LC_CTYPE has a value", () => {
    expect(hasLocale({ LANG: "ko_KR.UTF-8" })).toBe(true);
    expect(hasLocale({ LC_ALL: "C" })).toBe(true);
    expect(hasLocale({ LC_CTYPE: "UTF-8" })).toBe(true);
  });

  it("is false for none of them, an empty one, or a locale variable that is none of the three", () => {
    expect(hasLocale({})).toBe(false);
    expect(hasLocale({ LANG: "", LC_ALL: undefined })).toBe(false);
    expect(hasLocale({ LC_MESSAGES: "ko_KR.UTF-8", PATH: "/usr/bin" })).toBe(false);
  });
});

describe("withUtf8Locale", () => {
  it("adds LANG in the app's locale when the environment chooses none", () => {
    expect(withUtf8Locale({ HOME: "/h" }, "ko")).toEqual({ HOME: "/h", LANG: "ko_KR.UTF-8" });
    expect(withUtf8Locale({ HOME: "/h", LANG: "" }, "en-US")).toEqual({ HOME: "/h", LANG: "en_US.UTF-8" });
    expect(withUtf8Locale({ LC_MESSAGES: "x" }, "ja")).toEqual({ LC_MESSAGES: "x", LANG: "ja_JP.UTF-8" });
  });

  it("uses the locale registered for the app when none is given, and en_US.UTF-8 before that", () => {
    const env: Record<string, string | undefined> = {};
    expect(withUtf8Locale(env).LANG).toBe("en_US.UTF-8");
    setShellAppLocale("ko-KR");
    expect(withUtf8Locale(env).LANG).toBe("ko_KR.UTF-8");
    expect(withUtf8Locale(env, "ja").LANG).toBe("ja_JP.UTF-8");
  });

  it("leaves an environment that chooses a locale as it is, even the C locale", () => {
    for (const env of [{ LANG: "C" }, { LC_ALL: "en_US.UTF-8" }, { LC_CTYPE: "UTF-8" }, { LANG: "ko_KR.UTF-8" }]) {
      expect(withUtf8Locale(env, "ja")).toBe(env);
    }
  });

  it("does not change the environment it was given", () => {
    const env = { HOME: "/h" };
    const result = withUtf8Locale(env, "ko");
    expect(env).toEqual({ HOME: "/h" });
    expect(result).not.toBe(env);
  });
});
