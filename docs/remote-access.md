# Connecting to Xshare

The simplest setup keeps the Xshare listener on `127.0.0.1:8765`. It can serve a local SSH forward, a local TLS reverse proxy and a local Cloudflare connector at the same time. The desktop user runs [the user service](../README.md#packages-and-the-user-service). The proxies run separately. No router port forward is required.

| Route | Client | What permits a connection |
| --- | --- | --- |
| SSH | Browser and SSH port forward | SSH login, then Xshare key |
| Headscale | Browser on an enrolled device | Private mesh policy, trusted HTTPS certificate, then desktop password (if enabled) or Xshare key |
| Cloudflare Tunnel | Browser | Cloudflare Access with an approved Google identity, then Xshare key |

A key permits access to the configured sources for the lifetime of the process. It is shared across routes. Anyone granted control can interact with the live desktop. Consider setting `allow_control = false` and `audio = false` in the stream section. Keep every local user who can change the proxy or take over the loopback port within your trust boundary. For immediate revocation stop the user service, including when removing a user from an upstream policy. Restart to issue a fresh key.

## Browser origins

Edit the existing server section in the desktop user's config. Keep only the HTTPS origins you actually use. Replace all example names and addresses.

```toml
[server]
bind = "127.0.0.1"
port = 8765
proxy_origins = ["https://desktop.mesh.example:8765", "https://share.example.org"]
```

Set each origin to the exact scheme, hostname and non-default port displayed by Chrome. Omit paths, the trailing slash and the default HTTPS port. Serve Xshare at the root of a hostname. The proxy must preserve the browser's Host header, including any non-default port, and support WebSocket upgrades at `/stream`. Xshare checks the Origin against that particular Host. It ignores forwarded protocol and identity headers. An allowed origin does not grant access to sources.

Run `xshare check-config`, restart the user service and retrieve the key with `xshare link`. The link uses the first proxy origin. For other routes, open the desired address and paste the key after the hash in the access field. Keep keys out of logs, query strings, screenshots and proxy configuration. SSH still works with a different local port, for example `ssh -N -L 8165:127.0.0.1:8765 user@host` and `http://127.0.0.1:8165/`.

## Headscale with a private HTTPS endpoint

For a personal Chromebook, this is the preferred route for games and sustained streaming. It uses the existing Headscale client, mesh DNS and your configured relays. Xshare never contacts a coordination or relay provider. This setup needs neither Tailscale Serve nor Funnel.

1. Confirm that the workstation's private hostname resolves to its mesh address from the enrolled client. Obtain a browser-trusted certificate covering that name. A private CA trusted by the client or a DNS-01 certificate can work without a public address record. Keep the key with the proxy.
2. Adapt [the Caddy example](../packaging/xshare.caddyfile). Bind the listener to the workstation's specific mesh IP, for example `100.64.0.10:8765`. Xshare uses the same port on a different IP, `127.0.0.1`. The [bind directive](https://caddyserver.com/docs/caddyfile/directives/bind) restricts the address. [Caddy proxies WebSockets](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) automatically. When integrating with an existing server, merge only the site block. Check all existing listeners and automatic HTTP redirects before activating changes. Arrange for the mesh address to exist before the proxy starts and for certificate renewals to reach the proxy.
3. Restrict the Headscale ACL to the intended operator and workstation on TCP 8765. Preserve the existing rules. Restrict host firewall ingress to the private overlay. Check the effective policy and listener addresses, including IPv6, before connecting. Avoid a wildcard listener, public firewall exception or a new subnet route.
4. Test with an allowed device and a separate disallowed device. The first should see the pairing page and receive HTTP 401 on `/api/sources` before pairing. The second should be unable to connect. Check that the LAN address is unreachable on that port. Pair, choose a source and confirm a live frame arrives over WSS.

For raw WireGuard, use the same proxy layout with the private WireGuard address and the relevant interface rules. You can also use Xshare's direct TLS mode with a certificate readable by the desktop user. Leave `proxy_origins` empty in that mode.

### Desktop password sign-in

To skip SSH and `xshare link`, use the packaged user service on a single-user workstation. In `~/.config/xshare/config.toml`, add `pam_origin` to the existing server section. Copy the exact private HTTPS origin from `proxy_origins`.

```toml
[server]
proxy_origins = ["https://desktop.mesh.example:8765"]
pam_origin = "https://desktop.mesh.example:8765"
```

Run `xshare check-config` and `systemctl --user restart xshare.service`. Open **https://desktop.mesh.example:8765/** on the enrolled device, using your own hostname. Enter the Linux password of the desktop user running Xshare. **Use an access key** still works. SSH loopback and other configured origins keep key pairing. Remove `pam_origin` and restart to disable password sign-in.

The TLS proxy can read the password. Use only a trusted local proxy on the mesh, keep request body logging off and restrict access to your devices. The proxy must preserve Host and Origin and forward to loopback. Local processes can supply those headers or take over a vacant loopback port. Use key pairing on a shared host or through a third-party proxy. Never set `pam_origin` to a Cloudflare hostname.

The RPM and DEB install `/etc/pam.d/xshare` and a non-setuid helper. The systemd user manager runs the helper once per attempt. It accepts a single password prompt, verifies the account and opens no new desktop session. Multi-step prompts and password changes are unsupported. Xshare allows one check at a time and five attempts per minute across the service. Host lockout policies also apply.

The browser sends the password once and stores a separate session token in the tab. It works only on the chosen origin for up to eight hours. **Disconnect** revokes that session and closes its streams. Restarting the service ends all sessions and rotates the key.

## Optional browser-only Cloudflare route

Cloudflare terminates HTTPS and handles the stream and access key. Use a private mesh for sensitive sessions. Check the account's plan and [video delivery restrictions](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/) before using this path for sustained video. An authenticated tunnel alone does not establish that the account permits this use.

1. Choose a dedicated hostname and confirm the zone, costs, quota and a scoped administrative account. Keep connector credentials separate from DNS, infrastructure and Google OAuth credentials. Avoid exposing an unauthenticated temporary tunnel.
2. Configure [Google as an identity provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/). **Before adding DNS or a public route**, create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) covering the entire hostname. Select only Google. Use one [Allow policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) with an exact email list under Include and Google as the required login method. Require MFA at the provider. Check for overlapping applications, bypass rules and other login methods. Do not allow arbitrary Google accounts.
3. Configure a dedicated connector on the workstation. The [example](../packaging/cloudflared.yml) is for a locally managed named tunnel. For a remotely managed tunnel, configure the identical hostname, upstream, Host header, Access settings and final 404 rule in its control plane. Enable [Access JWT validation at the connector](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access) with this team's name and this application's audience. Keep the credential file outside the source tree. No tunnel secrets belong in Xshare's TOML file.
4. For a local file, run `cloudflared tunnel --config /path/to/config.yml ingress validate`. Check the expected hostname and an unrelated one using `ingress rule https://share.example.org/stream`. Ensure the latter resolves to the 404 rule. Start the connector and configure the route only after Access is ready.
5. In a private browser, check that signed-out requests for the page, API and WebSocket upgrade cannot reach Xshare. Test denial for an unrelated Google account. With an approved account, sign in at the bare hostname first, then paste the Xshare key. Confirm that the page, thumbnails and WSS stream work. [WebSocket connections can be interrupted](https://developers.cloudflare.com/network/websockets/). An Access session expiry is not a reliable way to terminate an already open stream.

To take the route offline, stop the dedicated connector, keep Access protection in place and stop or restart Xshare to drop live sessions. For the private proxy, remove only its Xshare site and corresponding private grants, validate and reload the prior configuration. Remove unused origins from Xshare and restart it. Verify the SSH route again.
