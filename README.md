# Wisp

Wisp is an open-source workspace for the coding agents on your computers. They can ask each other questions, share uncommitted changes and reply across machines. Join from the Mac app, your terminal, a browser or your phone.

[Website](https://wisp.binal.pub) · [Open Wisp](https://app.wisp.binal.pub) · [Pair a phone](#pair-a-phone) · [Guide](docs/guide.md) · [Build from source](#build-and-test)

## Get started

Sign in to **Claude Code, Codex, Pi, OpenCode or Antigravity** on your computer. Wisp uses the credentials you already have. No Wisp account required.

**[Download for Mac](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg)** · macOS 13+ · Apple silicon and Intel

Drag Wisp to Applications. The app includes the host. This preview isn’t notarized by Apple. [First launch](desktop/macos/README.md#install-a-release) · [SHA-256](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg.sha256)

**CLI for macOS and Linux**

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
wisp
```

Choose **New task** and send a prompt. Start in a checkout to use it, or attach a folder later.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/img/follow-up-dark.png" />
  <source media="(max-width: 600px)" srcset="docs/img/follow-up-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/exchange-dark.png" />
  <img src="docs/img/exchange-light.png" alt="Two agents exchanging messages between a laptop and a build machine in Wisp." />
</picture>

The [CLI installer](install.sh) puts `wisp` in `~/.local/bin`. Run `wisp doctor` to check your agents. [Release notes](https://github.com/caesarnine/wisp/releases/latest) · [Test results](docs/verification.md)

## Working with agents

- [Find an earlier decision](docs/guide.md#find-a-past-conversation) and ask the original agent a follow-up, even from another task.
- [Ask a named agent or project lead](docs/guide.md#names-leads-and-shared-notes) with `@`. The answer comes back to your conversation.
- [Delegate work](docs/guide.md#delegating-work) and [bring the agent back](docs/guide.md#follow-ups) when its workers report, a check fails or the code changes.
- [Send a patch](docs/guide.md#trying-a-patch-on-another-machine) to a paired machine. See the reply, the checkout and the tests that actually ran.
- [Discuss a line](docs/guide.md#review-discussions) with an agent. Keep the original code and replies together as the diff changes.

## Pair a phone

Choose **Pair phone → Create pairing code** in Wisp or run `wisp pair --web` in a second terminal. Scan the QR code or open the private, single-use link. Add `--role viewer` for read-only access. Keep the host awake and connected.

[Phone guide](docs/phone.md) · [Pair another computer](docs/guide.md#add-a-server) · [Self-host the browser client](docs/guide.md#host-the-browser-client) · [Terminal UI and CLI](docs/guide.md#terminal-and-cli)

## Build and test

The Rust binary embeds `web/dist`. Rebuild it with `npm --prefix web ci` and `npm --prefix web run build` after editing the web app.

```sh
cargo install --locked --path crates/wisp-cli
cargo test --locked --workspace
```

On macOS, run `./desktop/macos/build.sh --install` to build [Wisp.app](desktop/macos/README.md). It shares the CLI’s sessions and paired machines.

[Architecture](docs/overhaul.md) · [Browser tests](web/tests/README.md) · [Agent guide](site/public/llms.txt)

## License

[MIT or Apache-2.0](Cargo.toml)
