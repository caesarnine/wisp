# Wisp for Mac

Open a task in one window and review another in a second. Search earlier conversations with **⇧⌘F**, or choose **Needs Attention** from the Dock. The badge shows the total across the active window’s host and its paired machines.

## Install a release

**[Download Wisp for Mac](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg)** · macOS 13+ · Apple silicon and Intel · [SHA-256](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg.sha256)

Open `Wisp-macOS.dmg`, drag **Wisp** to **Applications** and eject the disk image. Launch Wisp from Applications. The app includes the Wisp host. Only install the CLI separately if you want the `wisp` command in your shell.

This preview is ad-hoc signed. Apple hasn’t verified the developer or notarized the app, so macOS may block first launch. If you’re unsure about a warning, stop and review [Apple’s guidance](https://support.apple.com/en-us/102445) or [build from source](#install-from-source).

To check that your download matches the release, save the disk image and checksum together. In that directory, run `shasum -a 256 -c Wisp-macOS.dmg.sha256`. Expect `Wisp-macOS.dmg: OK`.

To update, choose **Wisp → View Latest Release**, quit the app, then replace it in Applications. Your tasks and paired machines live outside the app. If a host is already running, Wisp reconnects to that version. Wait for active work to finish before restarting a host.

## Install from source

Use macOS 13 or newer, Apple’s Command Line Tools and the Rust toolchain for Wisp. From the repository root, run

```sh
./desktop/macos/build.sh --install
open "$HOME/Applications/Wisp.app"
```

The script builds a local, ad-hoc signed app for this Mac. To reuse an installed Wisp executable at the same version as this checkout, run `WISP_BIN="$(command -v wisp)" ./desktop/macos/build.sh --install`. Omit `--install` to leave the bundle in `desktop/macos/.build`.

## How it connects

The app opens the Wisp host already running on this Mac. If needed, it starts its bundled host on `127.0.0.1:7420` using your usual `~/.wisp` data and installed agent CLIs. No login item is added. The terminal UI, CLI, browser and paired devices can all work with the same host.

- **Wisp → Local Connection** lets you enter a port to attach only. Leave it blank for automatic startup. Wisp checks the standard LaunchAgent configuration and leaves a managed service in charge of startup.
- If you use custom relay, authentication or data settings, start your host with those options and select its port. A protected host still requires sign-in. For another computer, use **Wisp → Machines**.
- **Quit Wisp** closes the windows. The host, agents and terminals keep running until the host stops. After a host interruption, use **Reload Workspace** (⌘R) to reconnect and inspect the last turn before continuing.
- The app has its own WebKit storage for sign-in, appearance and unsent work. The last task reopens at launch. **Reopen Closed Window** (⇧⌘T) recovers recent windows and their separate drafts for up to seven days. **Copy Local Task Link** opens the task from another browser on this Mac.

## Shortcuts

| Action | Keys |
| --- | --- |
| New task or new window | ⌘N or ⇧⌘N |
| Command palette | ⌘K |
| Search conversations or find in this one | ⇧⌘F or ⌘F |
| Needs attention | ⌘1 |
| Open a file or toggle changes | ⌘P or ⇧⌘D |
| Back or forward | ⌘[ or ⌘] |
| Zoom in, zoom out, actual size | ⌘=, ⌘−, ⌘0 |

## Test

Build the app, then run `./desktop/macos/test.sh` in a Mac desktop session. The tests open AppKit windows with disposable Wisp data, WebKit storage, simulated agents and a local shell. Set `WISP_SHOTS` to an absolute directory to save the test windows as PNGs.

The app uses AppKit and WKWebView. Native commands call the same UI handlers as keyboard and pointer input. External web links open in the default browser. Only the main Wisp page gets the isolated window scripts. They pass a theme and attention count to the app, with no interface for starting processes or approving actions.

## Release builds

A manual run of [Release](../../.github/workflows/release.yml) builds all four CLI archives and a universal disk image. It runs the Mac tests on Apple silicon and Intel. Manual runs produce test artifacts only.

To reproduce that test on a Mac, put the two matching `wisp-*-apple-darwin.tar.gz` archives and their `.sha256` files in one directory. Run from the repository root.

```sh
desktop/macos/build.sh --universal /path/to/archives
desktop/macos/package.sh --preview
WISP_TEST_UI=1 desktop/macos/verify.sh --preview
```

The output is `desktop/macos/.build/dist/Wisp-macOS.dmg` and its SHA-256 checksum. Preview builds have ad-hoc signatures. macOS may block a downloaded preview. See [Apple’s guidance on opening downloaded apps](https://support.apple.com/en-us/102445) before deciding whether to open it.

Tagged releases require notarization by default. To deliberately publish an unnotarized preview for one tag, set the repository Actions variable `WISP_MACOS_PREVIEW_TAG` to that exact tag before pushing it. Label the preview in the README and website. Other tags still require signing.

For notarization, configure these GitHub Actions secrets on the repository. Keep the certificate and passwords out of the source tree and workflow logs.

- `MACOS_CERTIFICATE_P12_BASE64` holds a base64-encoded PKCS#12 export of one **Developer ID Application** certificate and its private key. `MACOS_CERTIFICATE_PASSWORD` unlocks the export.
- `APPLE_ID`, `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD` authorize [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) for the same team.

The tag must match the workspace version. The signing step imports the certificate into a temporary keychain, signs the host and app with hardened runtime, signs the disk image and submits it to Apple. A rejected submission, missing credential or failed Gatekeeper assessment stops publication. The release job checks all five downloads before publishing them together.
