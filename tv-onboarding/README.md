# Household YouTube for Samsung Tizen 10 (`v2.2.0`)

Single-app Cobalt + `StandaloneService` widget targeting Tizen 10 (`25_RSL_QTV_T10`, Node `v20.18.1`, Cobalt 25+). Tizen 8 dual-app (`Household-YouTube` + `TTHomePlay.Player`) compatibility has been removed.

## Build & Package

From this repository root (`household` branch, using Node 24, npm, and Python 3):

```sh
npm ci --prefix mods
npm ci --prefix standalone/service
node --test household/test/*.test.cjs
HOUSEHOLD_ORIGIN=https://tizentube.example.com node household/build.cjs
python3 tv-onboarding/package.py dist/TizenTube-Household-Cobalt.wgt dist-wgt --proxy-host 192.0.2.110
```

This outputs `Household-YouTube-Cobalt-2.2.0-<TV_IP>.wgt`. Install with Apps2Samsung using a Partner certificate covering the TV's current DUID:

```sh
apps2samsung-cli install dist-wgt/Household-YouTube-Cobalt-2.2.0-192.0.2.110.wgt --tv 192.0.2.110
```

## Tizen 10 Design & Hardening

1. **Single-app packaging (`--proxy-host <static-TV-IP>` required)**:
   - Tizen 9/10 enforces SMACK cross-package isolation under `/home/owner/share/`, so Cobalt and `StandaloneService` must share one package ID to read `/home/owner/share/tizentube-content/ssl/certs/<hash>.0`.
   - Loopback `--proxy=http://127.0.0.2:18101` is blocked; `--proxy-host` must be the TV's static LAN/VLAN IP (rebuild and reinstall if the TV IP changes).
2. **Isolated Cobalt `nativeID` (`com.samsung.tv.cobalt-app-test`, PR #770)**:
   - Prevents Samsung's background-preloaded stock YouTube (`9Ur5IzDKqV.TizenYouTube` on `com.samsung.tv.cobalt-yt`) from hijacking the Cobalt engine without `--proxy`.
3. **CommonJS `vm` banner (`household/build.cjs`, PR #767)**:
   - Tizen 10 `org.tizen.chromium-efl.wrt-service` (`node v20.18.1`, cwd `/`) executes `service/dist/index.js` via `vm.runInThisContext` without pre-bound `__dirname`, `__filename`, `module`, or `exports`. `build.cjs` prepends a safe fallback banner and targets `node: '20.18.1'`.
4. **Cold-boot 1970 clock guard (`cobaltProxyServer.js` & `cobaltSetup.js`, PR #771)**:
   - Refuses/defers CA and MITM leaf certificate generation (and invalidates pre-2025 cached certs) whenever `Date.now() < 2025-01-01`.
5. **Real loopback `tls.Server` + fail-closed MITM (`cobaltProxyServer.js`)**:
   - Binds real `127.0.0.1:0` `tls.Server` instances (`minVersion: 'TLSv1.2'`, `ALPNProtocols: ['http/1.1']`) and pipes raw TCP (`clientSocket <-> backend`), serving leaf-only 365-day certs.
   - `/household-start` requires `mitmReady && status.state === 'ready'` before issuing the `302` to `/tv#/browse?c=FEsubscriptions`.
   - Non-`/tv` `text/html` on `www.youtube.com`/`youtube.com` redirects `302` to `/tv#/browse?c=FEsubscriptions`; alternate YouTube web hosts (`m.youtube.com`, `music.youtube.com`, `youtu.be`, `*.youtube-nocookie.com`, `kids/studio/gaming/tv.youtube.com`) and plain-HTTP YouTube return `403`.
6. **Parallel bind & loopback version handoff (`household-entry.js`)**:
   - Binds `:18101` immediately on startup in parallel with `:18102` to eliminate cold-start `ECONNREFUSED` races.
   - Loopback-only, non-browser `POST /household-shutdown` (`X-Household-Version`) hands off `:18102`/`:18101` during `apps2samsung-cli` in-place upgrades without requiring a hard TV reboot.
