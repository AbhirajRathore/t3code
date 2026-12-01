# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input. Without the mobile app or T3 Connect, an iPhone or iPad can still get alerts from the [Home Screen web app](#iphone-and-ipad-without-the-app).

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (for the mobile app, direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## iPhone and iPad without the app

The web app can send a system notification when a thread finishes, fails, or needs your approval or input, even while it is closed. Tapping the notification opens the thread. It needs iOS or iPadOS 16.4 or later, and no T3 Connect sign-in.

1. Serve the host over [Tailscale HTTPS](./remote-access.md#tailscale-https) and open its `https://…ts.net` address in Safari on the device. Use the host's own address, not `app.t3.codes`.
2. Tap **Share → Add to Home Screen**, then open T3 Code from the new Home Screen icon. iOS sends notifications only to web apps opened this way. If the Home Screen app asks you to pair, paste a new pairing token.
3. In **Settings → General**, turn on **Phone notifications** and allow notifications when iOS asks.
4. Tap **Send test notification** to check that one arrives.

Other browsers that support web push, such as Chrome, Edge, and Firefox on a computer, can turn on **Phone notifications** the same way over HTTPS. A device that receives these notifications skips the matching system alerts from T3 Code while it is open, so they do not arrive twice. In Chrome and Edge, and in Firefox on a computer, a thread alert that arrives while a T3 Code window is in front shows no system notification; turn on **In-app notifications** in **Settings → General** to see it in the app instead, except for the thread you are viewing. Safari, iPhone, and iPad always show the system notification, and so does **Send test notification**.

- **Privacy**: Notifications show the thread's title and what happened, never message or agent content. They travel through the browser maker's push service (Apple's for iPhone), so the host needs outbound internet access. The phone needs your tailnet only to open the thread, not to receive the notification.
- **Who gets them**: Every device that turned on **Phone notifications** for this host. A device stops getting them when you turn the setting off there or [revoke its session](./remote-access.md#manage-or-revoke-access). Turning them on needs a session with the `orchestration:read` scope.
- **If they stop**: Open T3 Code from the Home Screen once; it renews its registration on launch. If they still do not arrive, turn **Phone notifications** off and on again.
- **iOS 16.4–18.3**: If T3 Code is already open in the background, tapping a notification brings it forward but may not switch to the thread (a WebKit bug).
- **Host settings (optional)**: Set `T3CODE_WEB_PUSH_SUBJECT` to a `mailto:` or `https:` contact for push services to reach you. To supply your own signing keys, set both `T3CODE_WEB_PUSH_VAPID_PUBLIC_KEY` and `T3CODE_WEB_PUSH_VAPID_PRIVATE_KEY` (the P-256 public point and private scalar, base64url-encoded); otherwise the host creates a key pair the first time it is needed. After the keys change, each device re-registers the next time it opens T3 Code.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
