# Household YouTube on Samsung Q70D

The child opens Household YouTube. A parent visits the local DietPi web app, signs in and approves the code displayed on the television. Once the device has a policy, the child browses and plays videos. Management stays in the DietPi browser UI.

## Build and verify the widget

Use the TizenTube fork at f99945a84ff767bf14ad8c1146e8e3fd49a3d628 and apply the household source patch. Build with Node 24 and npm, plus Python 3 for standard-library ZIP packaging and XML verification. The standalone service dependency lock is included in the patch. This build selects the Samsung Cobalt target only.

```sh
npm ci --prefix mods
npm ci --prefix standalone/service
node --test household/test/*.test.cjs
node household/build.cjs dist/TizenTube-Household-Cobalt.wgt
python3 household/verify.py dist/TizenTube-Household-Cobalt.wgt
```

The widget includes the existing fork's SponsorBlock module and builds its household code into the package. The default API origin is https://tizentube.example.com. For your LAN set `HOUSEHOLD_ORIGIN` to its exact HTTPS origin at build time (e.g. `HOUSEHOLD_ORIGIN=https://tizentube.your-domain.example node household/build.cjs`). The device service verifies TLS (deriving SNI `servername` from `ORIGIN`) and does not follow redirects. Your sidecar must be reachable under that hostname from the Samsung network. The local Wi-Fi does not replace the need for a trusted certificate.

## Signing and Samsung installation

The WGT is unsigned, ready to re-sign for the specific TV. Use Apps2Samsung with the project’s custom-WGT procedure, force Samsung certificate and partner signing as required by the fork’s installation guide. Select this exact WGT instead of a catalog package. Set the Samsung developer host to the address of the installation workstation and reboot when prompted by the TV. A valid Samsung signing identity and TV-specific certificate can be required. Keep certificates, signing passwords and device identifiers private. Record the unsigned and signed hashes separately.

The package ID is TTHomeQ70D. The app ID is TTHomeQ70D.TizenTubeStandalone and the service ID is TTHomeQ70D.StandaloneService. Cobalt launch metadata and the loopback proxy are specific to the supported target. Older legacy/debugger launchers are excluded. Confirm that Household YouTube starts on the actual firmware. If the app initially requests a relaunch, reopen it after the TV service starts.

After DietPi starts, open the Samsung app. It displays a one-time code for a parent to approve. If the initial source list is unavailable, review its status in the parent app. A paired TV needs one valid first policy before browsing. Devices that already have a validated policy retain it when DietPi is offline. The on-disk TV credential is private to the app service. Revocation requires reconnecting to DietPi before it takes effect.

## Verification and recovery

Confirm the physical Samsung shows the test block before first paint, keeps Back and navigation usable, filters Search and pagination, survives an offline relaunch, and skips a known sponsor segment when enabled. After a policy update the app refreshes the current browse page. During active playback it defers that refresh. The device acknowledgment for a recognized browse response proves filtering ran; focus recovery, actual pixels and sponsor playback still need hardware verification.

To roll back a paired Samsung, remove Household YouTube and reinstall a previously retained, correctly signed household package if available. Otherwise select the previous viewing arrangement and revoke the discarded pairing from Devices. The parent’s DietPi rules and reviews survive a TV uninstall. Reapprove the installation if app-private storage was cleared.

Sources: [fork](https://github.com/dkozickis/tizentube), [installation guide](https://github.com/dkozickis/tizentube/blob/household/docs/README.md), [upstream feed-filtering research](https://github.com/reisxd/TizenTube/pull/720).
