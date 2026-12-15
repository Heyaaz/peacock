(() => {
  const reportUrl = __REPORT_URL__;
  const mode = __SMOKE_MODE__;
  const report = (status, detail) => {
    const body = JSON.stringify({ status, detail });
    fetch(reportUrl, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body,
    }).catch(() => undefined);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const buttons = () => [...document.querySelectorAll("button")];
  const waitFor = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await sleep(50);
    }
    throw new Error(`timeout waiting for ${label}`);
  };
  (async () => {
    try {
      const newSession = await waitFor(
        () => document.querySelector('button[title="새 세션"]'),
        15000,
        "new session button",
      );
      newSession.click();
      const submit = await waitFor(
        () => {
          const dialog = document.querySelector("form.new-session-dialog");
          if (!dialog) return null;
          const button = dialog.querySelector('button[type="submit"]');
          return button && !button.disabled ? button : null;
        },
        15000,
        "enabled session start button",
      );
      submit.click();
      const composer = await waitFor(() => {
        const element = document.querySelector("textarea");
        return element && !element.disabled ? element : null;
      }, 20000, "enabled composer");
      await waitFor(
        () => !document.body.innerText.includes("시작하는 중"),
        20000,
        "session ready",
      );
      if (mode === "start") {
        report("pass", JSON.stringify({
          mode,
          text: document.body.innerText.slice(0, 1500),
        }));
        return;
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setter) throw new Error("textarea setter missing");
      setter.call(composer, "Native smoke check");
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(50);
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      let approved = false;
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (document.body.innerText.includes("NATIVE_SMOKE_OK")) break;
        if (!approved) {
          const approve =
            document.querySelector('button[data-approval-option].button-primary') ||
            document.querySelector("button[data-approval-option]");
          if (approve) {
            approve.click();
            approved = true;
          }
        }
        await sleep(50);
      }
      const text = document.body.innerText;
      if (!text.includes("NATIVE_SMOKE_OK")) {
        throw new Error(`assistant text missing\n${text.slice(0, 2000)}`);
      }
      const fold = document.querySelector('.transcript-entry.turn-fold button[aria-expanded="false"]');
      if (fold) fold.click();
      const toolShown = Boolean(
        await waitFor(
          () =>
            document.querySelector(
              "article.tool-card, .transcript-entry.tool-run, .transcript-entry.reader-run, .transcript-entry.reader-tool-entry",
            ),
          2000,
          "tool run",
        ).catch(() => null),
      );
      report("pass", JSON.stringify({
        mode,
        approved,
        toolShown,
        text: text.slice(0, 2000),
      }));
    } catch (error) {
      report("fail", `${String(error)}\n${document.body.innerText.slice(0, 2000)}`);
    }
  })();
})();
