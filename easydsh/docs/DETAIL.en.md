**Your DSH, wherever you are.** EasyDSH is a plugin for connecting to DSH remotely: it publishes your local DSH Web UI at a fixed HTTPS hostname, so you can open it from your phone, tablet or another computer after signing in with Cloudflare Access, with no inbound ports to open.

- **One-click setup**: enter a public hostname and a Cloudflare API Token; the plugin configures Access, the Tunnel, DNS and trusted hosts, then saves and enables remote access.
- **Automatic port sync**: whenever DSH starts on a new local port, the shared Tunnel ingress is updated to match.
- **Secure credentials**: tokens are kept in DSH Credentials and are never written to plaintext config, echoed back or logged.
- **Get started**: prepare a Cloudflare-hosted domain, an API Token and the local `cloudflared`, then configure remote access in the Settings tab of the EasyDSH bundle page, as shown below.

![EasyDSH configuration entry: the Settings tab of the EasyDSH bundle page, where the public hostname and Cloudflare API Token are entered](config-entry.en.svg)

## Install / update / uninstall

```sh
dsh plugin --profile desktop add "github:chenpey/easysuite#main&path:/easydsh"
dsh plugin --profile desktop exec easydsh-update
dsh plugin --profile desktop exec easydsh-uninstall --apply
```

The three commands install, update and fully uninstall the plugin; restart DSH after running one so it takes effect in new sessions.
