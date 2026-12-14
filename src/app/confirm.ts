export async function confirmChoice(message: string, detail?: string): Promise<boolean> {
  const settings = typeof window === "undefined" ? undefined : window.agentControlDesktop?.settings;
  if (!settings) return window.confirm(detail ? `${message}\n\n${detail}` : message);
  return settings.confirm(message, detail);
}
