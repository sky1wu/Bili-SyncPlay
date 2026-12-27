import type { BackgroundToContentMessage } from "../shared/messages";

// Consumers retain ownership of their message while tab discovery waits.
// Resolve it once, immediately before the synchronous fan-out to those tabs.
export type ContentNotification = () => BackgroundToContentMessage | null;

export async function notifyContentTabs(
  read: ContentNotification,
  urlPatterns: string[],
): Promise<void> {
  const tabs = await chrome.tabs.query({ url: urlPatterns });
  const message = read();
  if (!message) return;
  await Promise.all(
    tabs
      .filter((tab) => tab.id !== undefined)
      .map(async (tab) => {
        try {
          await chrome.tabs.sendMessage(tab.id!, message);
        } catch {
          // Ignore tabs without a ready content script.
        }
      }),
  );
}
