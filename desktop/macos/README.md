# Wisp for Mac

Open a task in one window and review another in a second. Search earlier conversations with **⇧⌘F**, or choose **Inbox** from the Dock. Its badge counts unresolved items across the active window’s host and its paired machines, even when the sidebar is hidden or filtered. Use **Home** for a briefing and **File → New Manager** to give a project a persistent agent.

## Install a release

**[Download Wisp for Mac · Managers build](https://github.com/caesarnine/wisp/releases/download/v0.5.0%2Bmanagers.1/Wisp-0.5.0-macOS.zip)** · macOS 13+ · Apple silicon and Intel · [SHA-256](https://github.com/caesarnine/wisp/releases/download/v0.5.0%2Bmanagers.1/Wisp-0.5.0-macOS.zip.sha256)

The release tag is `v0.5.0+managers.1`. The earlier 0.5.0 preview used a disk image. Choose the ZIP for the signed app with Home, Managers, saved environments and Inbox.

1. Open `Wisp-0.5.0-macOS.zip` if your browser hasn’t expanded it.
2. Drag **Wisp** to **Applications** and open it there. The app and bundled host are signed with Developer ID. Apple notarized the app, and its ticket is attached.
3. On Home, choose **New Manager** to give a project a name and instructions, or **New task** for a single prompt. [Set up your first Manager](../../docs/guide.md#create-your-first-manager).

Install the CLI separately only if you want the `wisp` command in your shell. The app and CLI share sessions and paired machines. If macOS reports a verification problem, stop and check the download against the [release](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1).

To verify the download, save the ZIP and checksum in the same directory. From that directory run

```sh
shasum -a 256 -c Wisp-0.5.0-macOS.zip.sha256
```

Expect `Wisp-0.5.0-macOS.zip: OK`.

To update, choose **Wisp → View Latest Release**, quit the app, then replace it in Applications. Your tasks and paired machines live outside the app. If a host is already running, Wisp reconnects to that version. Wait for active work to finish before restarting a host.

## Install from source

Use macOS 13 or newer, Apple’s Command Line Tools and the Rust toolchain for Wisp. From the repository root, run

```sh
./desktop/macos/build.sh --install
open "$HOME/Applications/Wisp.app"
```

The script builds a local, ad-hoc signed app for this Mac. To reuse a Wisp executable built from this checkout, run `WISP_BIN="$(command -v wisp)" ./desktop/macos/build.sh --install`. Omit `--install` to leave the bundle in `desktop/macos/.build`. An older binary can share the version number while embedding an earlier client. Use matching sources for the host and the [Manager interface](../../docs/evidence/management/mac-manager.png).

## How it connects

The app opens the Wisp host already running on this Mac. If needed, it starts its bundled host on `127.0.0.1:7420` using your usual `~/.wisp` data and installed agent CLIs. No login item is added. The terminal UI, CLI, browser and paired devices can all work with the same host.

- **Wisp → Local Connection** lets you enter a port to attach only. Leave it blank for automatic startup. Wisp checks the standard LaunchAgent configuration and leaves a managed service in charge of startup.
- If you use custom relay, authentication or data settings, start your host with those options and select its port. A protected host still requires sign-in. For another computer, use **Wisp → Machines**.
- **Quit Wisp** closes the windows. The host, agents and terminals keep running until the host stops. After a host interruption, use **Reload Workspace** (⌘R) to reconnect and inspect the last turn before continuing.
- The app has its own WebKit storage for sign-in, appearance and unsent work. The last workspace, Inbox, report or new task reopens at launch. **Reopen Closed Window** (⇧⌘T) recovers recent windows and their separate drafts for up to seven days. **Copy Local Link** opens a task or report in another browser on this Mac. It carries opaque identifiers only. Draft text stays with its window.

## Shortcuts

| Action | Keys |
| --- | --- |
| New task or new window | ⌘N or ⇧⌘N |
| Command palette | ⌘K |
| Search conversations or find in this one | ⇧⌘F or ⌘F |
| Home or Inbox | ⇧⌘H or ⌘1 |
| New Manager | ⌥⌘N |
| Open a file or toggle changes | ⌘P or ⇧⌘D |
| Back or forward | ⌘[ or ⌘] |
| Zoom in, zoom out, actual size | ⌘=, ⌘−, ⌘0 |

## Test

Build the app, then run `./desktop/macos/test.sh` in a Mac desktop session. The tests open AppKit windows with disposable Wisp data, WebKit storage, simulated agents and a local shell. Set `WISP_SHOTS` to an absolute directory to save the test windows as PNGs.

The app uses AppKit and WKWebView. Native commands call the same UI handlers as keyboard and pointer input. External web links open in the default browser. Only the main Wisp page gets the isolated window scripts. They pass a theme and attention count to the app, with no interface for starting processes or approving actions.

## Release builds

A manual run of [Release](../../.github/workflows/release.yml) with the SHA-256 input **empty** builds all four CLI archives and a universal test image. It runs the Mac tests on Apple silicon and Intel and publishes nothing.

To reproduce that test on a Mac, put the two matching `wisp-*-apple-darwin.tar.gz` archives and their `.sha256` files in one directory. Run from the repository root.

```sh
desktop/macos/build.sh --universal /path/to/archives
desktop/macos/package.sh --preview
WISP_TEST_UI=1 desktop/macos/verify.sh --preview
```

The output is `desktop/macos/.build/dist/Wisp-macOS.dmg` and its SHA-256 checksum. Preview builds have ad-hoc signatures. macOS may block a downloaded preview. See [Apple’s guidance on opening downloaded apps](https://support.apple.com/en-us/102445) before deciding whether to open it.

### Sign and notarize a ZIP on your Mac

Sign in to the full Xcode app with your Apple Developer account. The login Keychain needs one valid [Developer ID Application](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/) identity for your team, including its private key. This workflow uses Xcode’s Direct Distribution service. It keeps the key in Keychain and does not require a certificate export or an app-specific password.

Build the universal app from the two matching Mac archives described above. Replace `YOURTEAMID` with the ten-character team ID. The prepare step prints a new archive path. Save it so you can resume after Apple finishes processing.

```sh
desktop/macos/build.sh --universal /path/to/archives
archive="$(desktop/macos/direct.sh --prepare YOURTEAMID)"
echo "$archive"
desktop/macos/direct.sh --submit "$archive"
```

Only `--submit` sends the app and bundled host to Apple for private notarization. It does not publish a release. To retrieve the accepted build, run

```sh
desktop/macos/direct.sh --export "$archive"
```

If Xcode reports that the archive is still processing, retry **only the export** with the same archive. The script checks the extracted app, both architectures, the developer identity, Apple’s stapled ticket and Gatekeeper. It places `Wisp-<version>-macOS.zip` and its SHA-256 checksum beside the archive. Share the ZIP and checksum. To install, double-click the ZIP, move **Wisp** to **Applications** and open it there.

### Publish a notarized ZIP and matching CLI archives

1. Match the Rust, WebAssembly and web versions. Rebuild the embedded UI, update the lockfiles and download links, and merge the verified source into `main`. Use the same source when preparing the signed app.
2. Verify the exported ZIP with `WISP_TEST_UI=1 desktop/macos/verify.sh --zip /path/to/export`. Save a GitHub release **draft** for an unused `v<version>` tag targeting `main`. A second build of an existing version can add build metadata, as in `v0.5.0+managers.1`. Include a title and notes. Attach only the exported ZIP and its matching `.sha256` file.
3. Run **Release** on `main` and enter the 64-character SHA-256 from the local checksum. For a tag with build metadata, also enter its full name in the release tag field. This requests publication. The workflow builds all four CLI packages and tests the universal build on both Mac architectures. It also downloads the draft ZIP, verifies its digest, Developer ID signatures, Apple ticket and Gatekeeper assessment, and runs the app tests on a fresh extraction.
4. The workflow verifies all ten uploaded files before marking the release latest at the tested commit. It refuses an existing tag, a changed `main`, extra assets or mismatched files. If a run stops, inspect the draft before retrying. It never replaces existing assets. The test disk image stays in Actions.

### Publish a release disk image with GitHub Actions

Tagged releases require notarization by default. To deliberately publish an unnotarized preview for one tag, set the repository Actions variable `WISP_MACOS_PREVIEW_TAG` to that exact tag before pushing it. Label the preview in the README and website. Other tags still require signing.

For notarization, configure these GitHub Actions secrets on the repository. Keep the certificate and passwords out of the source tree and workflow logs.

- `MACOS_CERTIFICATE_P12_BASE64` holds a base64-encoded PKCS#12 export of one **Developer ID Application** certificate and its private key. `MACOS_CERTIFICATE_PASSWORD` unlocks the export.
- `APPLE_ID`, `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD` authorize [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) for the same team.

The tag must match the workspace version. The signing step imports the certificate into a temporary keychain, signs the host and app with hardened runtime, signs the disk image and submits it to Apple. A rejected submission, missing credential or failed Gatekeeper assessment stops publication. The release job checks all five downloads before publishing them together.
