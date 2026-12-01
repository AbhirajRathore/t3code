import type { HandedOverAlert } from "./webPush.logic";

type HandedOverAlertListener = (alert: HandedOverAlert) => void;

const listeners = new Set<HandedOverAlertListener>();

/**
 * Pushed alerts the push worker gave a focused window instead of showing them. WebPushSync hears
 * them from the worker; the thread notifications show them by the page's own rules.
 */
export function subscribeHandedOverAlerts(listener: HandedOverAlertListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function handOverAlert(alert: HandedOverAlert): void {
  for (const listener of listeners) listener(alert);
}
