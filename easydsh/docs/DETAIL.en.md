**Your DSH, wherever you are.** EasyDSH is a plugin for connecting to DSH remotely: it publishes your local DSH Web UI at a fixed HTTPS hostname, so you can open it from your phone, tablet or another computer after signing in with Cloudflare Access, with no inbound ports to open.

- **One-click setup**: enter a public hostname and a Cloudflare API Token; the plugin configures Access, the Tunnel, DNS and trusted hosts, then saves and enables remote access.
- **Automatic port sync**: whenever DSH starts on a new local port, the shared Tunnel ingress is updated to match.
- **Secure credentials**: tokens are kept in DSH Credentials and are never written to plaintext config, echoed back or logged.
- **Permanent session delete from the session menu**: adds a red “Delete session” item to the session context menu; after a confirmation it permanently removes that session and its subagent or side conversation history, which cannot be undone, and then refreshes the sidebar list. It works the same on phones, tablets and desktop browsers, including remote access through Cloudflare Access, and expects DSH JSONL session storage with a session that is not currently held by the running DSH process (restart DSH and try again when it is held).
- **Restart and update from DSH Settings**: on the **DSH Settings → Restart & update** page, “Restart only” restarts DSH, each self-authored plugin you installed (`github:chenpey/...`) has an “Update and restart” row, and “Update all and restart” updates all of them at once; macOS, Windows and Linux are supported: on macOS DSH is asked to quit gracefully and then reopened by bundle path first and bundle id as fallback, reporting success only once DSH probes as running (a launch that never comes up reports `open-failed` and asks for a manual start), while on Windows and Linux DSH is first asked to exit and its main process is ended if it does not exit within the grace period, then DSH is reopened (whether tasks are running again is re-checked right before the main process is ended, and macOS also checks before asking DSH to quit); also available remotely through Cloudflare Access on phones, tablets and desktop browsers; running tasks or scheduled reminders keep the current state and show a notice, and a failed update does not restart DSH; the log is written to `easydsh-restart.log`.
- **Get started**: prepare a Cloudflare-hosted domain, an API Token and the local `cloudflared`, then configure remote access in the Settings tab of the EasyDSH bundle page, as shown below.

![EasyDSH configuration entry: the Settings tab of the EasyDSH bundle page, where the public hostname and Cloudflare API Token are entered](config-entry.en.svg)

## Install / update / uninstall / restart

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
dsh plugin --profile desktop exec easydsh-restart
```

The four commands install, update, fully uninstall and restart DSH. The restart command supports macOS, Windows and Linux: on macOS it asks DSH to quit gracefully and reopens the app once the old process is gone (bundle path first, bundle id as fallback) and only reports success once DSH probes as running, so a launch that never comes up reports `open-failed` and asks for a manual start; on Windows and Linux it first asks DSH to exit, ends the DSH main process if it is still running after the grace period (whether tasks are running again is re-checked right before that), and reopens DSH once the old process is gone; running tasks or reminders keep DSH in its current state and show a notice; see `easydsh-restart.log` in the profile directory when a restart fails; the first macOS run needs the current terminal allowed to control “DeepSeek Harness” under System Settings → Privacy & Security → Automation. Restart DSH after the other commands so they take effect in new sessions.
