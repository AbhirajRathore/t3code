import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type WebPushNotificationTitles,
  type WebPushOutcome,
  type WebPushSendTestResult,
  WebPushError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { isElectron } from "~/env";
import type { MessageResolver } from "~/i18n/messages";
import type { WebPushSupport } from "~/notifications/webPush.logic";
import {
  disableWebPush,
  enableWebPush,
  forgetWebPushRegistration,
  isWebPushActiveOnThisDevice,
  readWebPushEndpoint,
  readWebPushSupport,
  subscribeWebPushActive,
} from "~/notifications/webPushClient";
import { usePrimaryEnvironment } from "~/state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { webPushEnvironment } from "~/state/webPush";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const SUPPORT_MESSAGES = {
  "needs-home-screen": msg(
    "To get notifications on this iPhone or iPad, tap Share, then Add to Home Screen, and open T3 Code from the Home Screen.",
  ),
  "ios-too-old": msg("Notifications on iPhone and iPad need iOS 16.4 or later."),
  "needs-https": msg(
    "Open T3 Code over HTTPS to get notifications here, for example with Tailscale Serve.",
  ),
  unsupported: msg("This browser cannot receive push notifications."),
} satisfies Record<Exclude<WebPushSupport, "supported">, string>;

const isWebPushError = Schema.is(WebPushError);

/** The server holds no subscription for this device under this session, so it pushes nothing here. */
function isNotRegistered(cause: Cause.Cause<unknown>): boolean {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  return isWebPushError(error) && error.reason === "not-registered";
}

const TEST_RESULT_MESSAGES = {
  delivered: msg("Test notification sent. It should arrive in a few seconds."),
  gone: msg("This device's push subscription has expired. Turn notifications off and on again."),
  rejected: msg("The push service rejected the test notification."),
  unreachable: msg("Could not reach the push service. Try again later."),
} satisfies Record<WebPushSendTestResult["status"], string>;

// Same English as the in-app alerts, so both read the same in every language.
const NOTIFICATION_TITLES = {
  completed: msg("Thread completed"),
  failed: msg("Thread failed"),
  approval: msg("Approval needed"),
  input: msg("Input needed"),
} satisfies Record<WebPushOutcome, string>;

function notificationTitles(resolve: MessageResolver): WebPushNotificationTitles {
  return {
    completed: resolve(NOTIFICATION_TITLES.completed),
    failed: resolve(NOTIFICATION_TITLES.failed),
    approval: resolve(NOTIFICATION_TITLES.approval),
    input: resolve(NOTIFICATION_TITLES.input),
  };
}

function notificationPermissionDenied(): boolean {
  return typeof Notification !== "undefined" && Notification.permission === "denied";
}

/** Web Push for this browser, offered when the primary environment can send it. */
export function WebPushSettingsRow() {
  const environment = usePrimaryEnvironment();
  const environmentId = environment?.environmentId ?? null;
  const canRegister = useAtomValue(webPushEnvironment.register.permissionAtom(environmentId));
  // Electron already shows system notifications while it runs, and has no push service.
  if (
    isElectron ||
    environmentId === null ||
    !canRegister ||
    environment?.serverConfig?.environment.capabilities.webPush !== true
  ) {
    return null;
  }
  return <WebPushSettingsControl key={environmentId} environmentId={environmentId} />;
}

function WebPushSettingsControl({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const resolve = useMessages();
  const [support] = useState(readWebPushSupport);
  const active = useSyncExternalStore(subscribeWebPushActive, isWebPushActiveOnThisDevice);
  const [busy, setBusy] = useState<"enabling" | "disabling" | "testing" | null>(null);
  const [denied, setDenied] = useState(notificationPermissionDenied);
  const [notice, setNotice] = useState<string | null>(null);
  // Loaded before the tap: Safari prompts only when permission is requested before any await.
  const config = useEnvironmentQuery(
    support === "supported" ? webPushEnvironment.config({ environmentId, input: {} }) : null,
    resolve,
  );
  const register = useAtomCommand(webPushEnvironment.register, { reportFailure: false });
  const unregister = useAtomCommand(webPushEnvironment.unregister, { reportFailure: false });
  const sendTest = useAtomCommand(webPushEnvironment.sendTest, { reportFailure: false });
  const vapidPublicKey = config.data?.vapidPublicKey ?? null;

  const enable = async (key: string) => {
    setBusy("enabling");
    setNotice(null);
    const result = await enableWebPush({
      vapidPublicKey: key,
      register: async (input) => {
        const registered = await register({ environmentId, input });
        if (registered._tag === "Failure") {
          throw new Error(formatEnvironmentQueryError(registered.cause, resolve));
        }
      },
      appOrigin: window.location.origin,
      titles: notificationTitles(resolve),
    });
    setBusy(null);
    setDenied(result._tag === "denied");
    if (result._tag === "unsupported") setNotice(resolve(SUPPORT_MESSAGES.unsupported));
    if (result._tag === "failed") {
      setNotice(gt("Could not turn on notifications: {error}", { error: result.message }));
    }
  };

  const disable = async () => {
    setBusy("disabling");
    setNotice(null);
    const result = await disableWebPush({
      unregister: async (input) => {
        const unregistered = await unregister({ environmentId, input });
        if (unregistered._tag === "Failure") {
          throw new Error(formatEnvironmentQueryError(unregistered.cause, resolve));
        }
      },
    });
    setBusy(null);
    if (result._tag === "failed") {
      setNotice(gt("Could not turn off notifications: {error}", { error: result.message }));
    }
  };

  const sendTestNotification = async () => {
    setBusy("testing");
    setNotice(null);
    const endpoint = await readWebPushEndpoint();
    if (endpoint === null) {
      forgetWebPushRegistration();
      setBusy(null);
      setNotice(gt("This device has no push subscription. Turn notifications off and on again."));
      return;
    }
    const result = await sendTest({
      environmentId,
      input: {
        endpoint,
        title: gt("Test notification"),
        body: gt("Notifications from T3 Code will look like this."),
      },
    });
    setBusy(null);
    // The server no longer pushes here, so this page's own alerts must show again.
    if (
      result._tag === "Success" ? result.value.status === "gone" : isNotRegistered(result.cause)
    ) {
      forgetWebPushRegistration();
    }
    setNotice(
      result._tag === "Success"
        ? resolve(TEST_RESULT_MESSAGES[result.value.status])
        : gt("Could not send a test notification: {error}", {
            error: formatEnvironmentQueryError(result.cause, resolve),
          }),
    );
  };

  const checked = busy === "enabling" || (busy !== "disabling" && active);
  const description =
    support !== "supported"
      ? resolve(SUPPORT_MESSAGES[support])
      : denied
        ? gt(
            "Notifications are blocked for T3 Code. Allow them in your browser or system settings, then try again.",
          )
        : gt(
            "Get a system notification on this device when a thread finishes, fails, or needs input or approval, even while T3 Code is closed.",
          );
  const status =
    busy === "enabling"
      ? gt("Turning on notifications…")
      : (notice ??
        (config.error === null
          ? null
          : gt("Could not load notification settings: {error}", { error: config.error })));

  return (
    <SettingsRow
      {...searchableSetting("phone-notifications")}
      description={description}
      status={status}
      control={
        <div className="flex items-center gap-2">
          {active ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void sendTestNotification()}
            >
              <T>Send test notification</T>
            </Button>
          ) : null}
          <Switch
            checked={checked}
            disabled={
              busy !== null || (!active && (support !== "supported" || vapidPublicKey === null))
            }
            onCheckedChange={(next) => {
              if (!next) void disable();
              else if (vapidPublicKey !== null) void enable(vapidPublicKey);
            }}
            aria-label={gt("Phone notifications")}
          />
        </div>
      }
    />
  );
}
