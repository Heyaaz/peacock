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
  const runBrowser = async () => {
    const base = reportUrl.replace(/\/report$/, "");
    const post = (pathName, value) =>
      fetch(base + pathName, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify(value),
      }).then((response) => response.text());
    const waitAsync = async (probe, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = await probe();
        if (value) return value;
        await sleep(100);
      }
      throw new Error(`timeout waiting for ${label}`);
    };
    const bridge = await waitFor(() => window.agentControlDesktop?.browserPane, 15000, "browser bridge");
    const id = "smoke-browser";
    let latest = null;
    bridge.onState((state) => {
      if (state.id === id) latest = state;
    });
    await bridge.show(id, base + "/page", { x: 40, y: 80, width: 640, height: 420 });
    await waitFor(
      () => latest && !latest.loading && latest.url.includes("/page") && latest.title === "Peacock Smoke Page",
      20000,
      "browser page load",
    );
    const shot = await bridge.snapshot(id);
    if (typeof shot !== "string" || !shot.startsWith("data:image/png;base64,") || shot.length < 2000) {
      throw new Error(`invalid snapshot: ${String(shot).slice(0, 120)}`);
    }
    const grant = await bridge.issueGrant(id, "Smoke agent");
    await post("/grant", { port: grant.port, secret: grant.secret });
    const controlOf = async () => (await bridge.agentControls()).find((entry) => entry.id === id)?.agentControl;
    await waitAsync(async () => (await controlOf())?.connectedClients > 0, 20000, "CDP client connection");
    await waitAsync(async () => (await controlOf())?.control === "help_requested", 30000, "help request");
    await bridge.takeControl(id);
    const human = await waitAsync(async () => {
      const control = await controlOf();
      return control?.control === "human_control" ? control : null;
    }, 5000, "human control");
    await bridge.handBack(id);
    const back = await waitAsync(async () => {
      const control = await controlOf();
      return control?.control === "agent" ? control : null;
    }, 5000, "agent control");
    const cdp = JSON.parse(await post("/cdp-wait", {}));
    await bridge.revoke(id);
    const afterRevoke = await controlOf();
    report("pass", JSON.stringify({
      mode,
      snapshotBytes: shot.length,
      grantPort: grant.port,
      humanRequest: human.request?.state,
      backRequest: back.request?.state,
      backOutcome: back.request?.outcome,
      revoked: afterRevoke === undefined,
      cdp,
    }));
  };
  if (mode === "browser") {
    runBrowser().catch((error) => report("fail", `${String(error)} ${JSON.stringify(error && typeof error === "object" ? { ...error } : null)}\n${error && error.stack}\n${document.body.innerText.slice(0, 1000)}`));
    return;
  }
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
        confirmations: window.peacockSmokeConfirmations ?? [],
        overflowX: [...document.querySelectorAll("*")]
          .filter((element) => element.scrollWidth > element.clientWidth + 1 && (element.tagName === "TEXTAREA" || element === document.scrollingElement || /auto|scroll/.test(getComputedStyle(element).overflowX)))
          .slice(0, 12)
          .map((element) => `${element.tagName}.${String(element.className).slice(0, 60)} ${element.scrollWidth}/${element.clientWidth}`),
        text: text.slice(0, 2000),
      }));
    } catch (error) {
      report("fail", `${String(error)} confirmations=${JSON.stringify(window.peacockSmokeConfirmations ?? [])}\n${document.body.innerText.slice(0, 1500)}`);
    }
  })();
})();
