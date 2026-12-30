**Your DSH, wherever you are.** EasyDSH is a plugin for connecting to DSH remotely: it publishes your local DSH Web UI at a fixed HTTPS hostname, so you can open it from your phone, tablet or another computer after signing in with Cloudflare Access, with no inbound ports to open.

- **One-click setup**: enter a public hostname and a Cloudflare API Token; the plugin configures Access, the Tunnel, DNS and trusted hosts, then saves and enables remote access.
- **Automatic port sync**: whenever DSH starts on a new local port, the shared Tunnel ingress is updated to match.
- **Secure credentials**: tokens are kept in DSH Credentials and are never written to plaintext config, echoed back or logged.
- **Permanent session delete from the session menu**: adds a red “Delete session” item to the session context menu; after a confirmation it permanently removes that session and its subagent or side conversation history, which cannot be undone, and then refreshes the sidebar list. It works the same on phones, tablets and desktop browsers, including remote access through Cloudflare Access, and expects DSH JSONL session storage with a session that is not currently held by the running DSH process (restart DSH and try again when it is held).
- **One-click plugin update**: opening the Settings tab on the EasyDSH bundle page checks the upstream version on GitHub (`GET /easydsh/api/update`: `current` is the version the running DSH loaded, `installed` is the version in the profile's `node_modules/easydsh/package.json` on disk, falling back to the module's own `package.json` when no profile is readable, `hasUpdate` compares `installed` with upstream, and `restartRequired` flags an installed update that still needs a DSH restart; `?refresh=1` bypasses the one-minute cache); when a newer release is available, the top update banner shows an “Update now” button that updates the package and then immediately re-checks the live state with `GET /easydsh/api/update?refresh=1`, reporting in the same banner that the installed version is X and DSH must be restarted (falling back to deriving that from the update result's `after` version against the running version when the re-check fails), while an already-current install reports in the same place that the plugin is up to date, and a disk that is already newer than the running DSH (including after reopening the page) reports the pending restart without an “Update now” button. The banner keeps reporting the running version until DSH restarts, and a self-authored plugin row is not rewritten after its update.
- **Self-authored plugin updates in one place**: the Settings tab gains a “Self-authored plugins” section that lists the installed plugins whose profile dependency spec comes from `github:chenpey/...` together with their upstream versions (`@local/easydev` is managed independently on EasyDev's own settings page and is neither listed nor updated here); each row has an “Update” action that updates that one plugin and then reports that DSH must be restarted to apply it. The update pauses with an explanation while DSH is running a task, has background jobs or has a scheduled reminder, one plugin is updated at a time, and the plugin may still need its own sync step.
- **Get started**: prepare a Cloudflare-hosted domain, an API Token and the local `cloudflared`, then configure remote access in the Settings tab of the EasyDSH bundle page, as shown below.

![EasyDSH configuration entry: the Settings tab of the EasyDSH bundle page, where the public hostname and Cloudflare API Token are entered](config-entry.en.svg)

## Install / update / uninstall

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

The three commands install, update from a terminal, and fully uninstall EasyDSH. Restart DSH after running them from a terminal so they take effect in new sessions; for routine updates you can also click “Update now” in the EasyDSH Settings tab banner, then restart DSH to apply the update.
