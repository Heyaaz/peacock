// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MessageDeliveryAttempt } from "../message-delivery";
import { MessageDeliveryRow } from "./transcript-cards";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("dismisses a failed delivery and offers nothing to dismiss while it is pending", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onDismiss = vi.fn();
  const attempt: MessageDeliveryAttempt = {
    id: "attempt-1",
    sessionId: "s",
    input: { text: "look", images: [], files: [] },
    state: "failed",
    retrying: false,
    submitting: false,
  };
  const close = () => container.querySelector<HTMLButtonElement>('button[aria-label="닫기"]');
  await act(async () => root.render(<MessageDeliveryRow attempt={attempt} onDismiss={onDismiss} />));
  await act(async () => close()!.click());
  expect(onDismiss).toHaveBeenCalledExactlyOnceWith("attempt-1");
  await act(async () => root.render(<MessageDeliveryRow attempt={{ ...attempt, state: "pending" }} onDismiss={onDismiss} />));
  expect(close()).toBeNull();
  await act(async () => root.unmount());
});
