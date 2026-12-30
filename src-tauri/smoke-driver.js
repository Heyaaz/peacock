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
      () => latest && !latest.loading && latest.url.includes("/page") && latest.title === "Themis Smoke Page",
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
      const wantedAgent = mode === "steer-omp" || mode === "attach" ? "omp" : "gjc";
      const radio = await waitFor(
        () => document.querySelector(`form.new-session-dialog input[name="session-agent"][value="${wantedAgent}"]`),
        5000,
        "agent option",
      ).catch(() => null);
      if (radio && !radio.checked) radio.click();
      await sleep(100);
      const chatSurface = [...document.querySelectorAll("form.new-session-dialog .session-kind-switch button")]
        .find((button) => button.textContent.trim() === "채팅");
      if (chatSurface && chatSurface.getAttribute("aria-pressed") !== "true") chatSurface.click();
      await sleep(100);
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
      const type = async (value) => {
        setter.call(composer, value);
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(50);
        composer.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      };
      if (mode === "steer" || mode === "steer-omp") {
        const chips = () => [...document.querySelectorAll(".composer-queue-item")];
        const chipFor = (value) => chips().find((chip) => chip.textContent.includes(value));
        await type("Native steer start");
        await waitFor(() => document.querySelector("button.send-button--stop:not([disabled])"), 10000, "running state");
        const steps = [];
        for (const index of [1, 2]) {
          const value = `Native steer follow ${index}`;
          await type(value);
          const send = await waitFor(() => chipFor(value)?.querySelector("button.composer-queue-send"), 5000, `queued chip ${index}`);
          const started = Date.now();
          send.click();
          const seen = [];
          let cleared = 0;
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const chip = chipFor(value);
            const label = chip ? (chip.querySelector("em")?.textContent || chip.className) : "none";
            if (seen.at(-1) !== label) seen.push(label);
            if (!chip) {
              cleared += 1;
              if (cleared >= 10) break;
            } else cleared = 0;
            await sleep(30);
          }
          steps.push({ value, states: seen, clearedAfterMs: Date.now() - started - 300, cleared: !chipFor(value) });
        }
        await waitFor(() => document.body.innerText.includes("NATIVE_STEER_OK"), 10000, "turn end");
        await waitFor(() => document.querySelector("button.send-button--stop[disabled]"), 5000, "idle state");
        await sleep(1500);
        const stored = Object.keys(localStorage)
          .filter((key) => key.startsWith("themis.composer.queue."))
          .map((key) => [key, localStorage.getItem(key)]);
        const leftover = chips().map((chip) => chip.textContent);
        const transcript = document.body.innerText;
        const delivered = [1, 2].every((index) => transcript.includes(`Native steer follow ${index}`));
        const ok = steps.every((step) => step.cleared) && leftover.length === 0 && delivered;
        report(ok ? "pass" : "fail", JSON.stringify({ mode, steps, leftover, stored, delivered, text: transcript.slice(0, 1500) }));
        return;
      }
      if (mode === "attach") {
        const dropped = new Event("drop", { bubbles: true, cancelable: true });
        const files = [new File(["smoke attachment body"], "첨부 메모.md", { type: "text/markdown" })];
        Object.defineProperty(dropped, "dataTransfer", { value: { files, types: ["Files"] } });
        document.querySelector(".app-shell").dispatchEvent(dropped);
        await waitFor(() => composer.closest("form").innerText.includes("첨부 메모.md"), 5000, "attached file");
        await type("Read the attached file");
        await waitFor(() => /ATTACH_(READ|FAILED)/u.test(document.body.innerText), 15000, "attachment answer");
        const read = document.body.innerText.includes("ATTACH_READ smoke attachment body");
        await sleep(14000);
        const warned = document.querySelector(".message--delivery-failed") !== null;
        const rows = [...document.querySelectorAll(".message--user")].map((row) => row.innerText);
        report(read && !warned && rows.length === 1 ? "pass" : "fail", JSON.stringify({ mode, read, warned, rows }));
        return;
      }
      await type("Native smoke check");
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
        confirmations: window.themisSmokeConfirmations ?? [],
        overflowX: [...document.querySelectorAll("*")]
          .filter((element) => element.scrollWidth > element.clientWidth + 1 && (element.tagName === "TEXTAREA" || element === document.scrollingElement || /auto|scroll/.test(getComputedStyle(element).overflowX)))
          .slice(0, 12)
          .map((element) => `${element.tagName}.${String(element.className).slice(0, 60)} ${element.scrollWidth}/${element.clientWidth}`),
        text: text.slice(0, 2000),
      }));
    } catch (error) {
      report("fail", `${String(error)} confirmations=${JSON.stringify(window.themisSmokeConfirmations ?? [])}\n${document.body.innerText.slice(0, 1500)}`);
    }
  })();
})();
