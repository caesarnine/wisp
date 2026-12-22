# Wisp

Wisp is an open-source workspace for the coding agents on your computers. They can ask each other questions, share uncommitted changes and reply across machines. Work with them from your terminal, browser or phone.

[Website](https://wisp.binal.pub) · [Open Wisp](https://app.wisp.binal.pub) · [Pair a phone](#pair-a-phone) · [Guide](docs/guide.md) · [Build from source](#build-and-test)

## Get started

Sign in to **Claude Code, Codex, Pi, OpenCode or Antigravity** on macOS or Linux. Wisp uses your installed CLIs and their credentials. No Wisp account required.

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
wisp
```

Choose **New task** and send a prompt. Start in a checkout to use it, or leave the folder empty and attach one later. Run `wisp doctor` to check which agents are ready.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/img/follow-up-dark.png" />
  <source media="(max-width: 600px)" srcset="docs/img/follow-up-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/exchange-dark.png" />
  <img src="docs/img/exchange-light.png" alt="Two agents exchanging messages between a laptop and a build machine in Wisp." />
</picture>

The [installer](install.sh) puts the latest release in `~/.local/bin`. [Release notes](https://github.com/caesarnine/wisp/releases/latest) · [Test results](docs/verification.md)

## Working with agents

- [Find an earlier decision](docs/guide.md#find-a-past-conversation) and ask the original agent a follow-up, even from another task.
- [Send a patch](docs/guide.md#trying-a-patch-on-another-machine) to a paired machine. See the reply, the checkout and the tests that actually ran.
- [Discuss a line](docs/guide.md#review-discussions) with an agent. Keep the original code and replies together as the diff changes.

## Pair a phone

Run `wisp pair --web` in a second terminal. Scan the QR code or open the private, single-use link. Add `--role viewer` for read-only access. Keep the host awake and connected.

[Phone guide](docs/phone.md) · [Pair another computer](docs/guide.md#add-a-server) · [Self-host the browser client](docs/guide.md#host-the-browser-client) · [Terminal UI and CLI](docs/guide.md#terminal-and-cli)

## Build and test

The Rust binary embeds `web/dist`. Rebuild it with `npm --prefix web ci` and `npm --prefix web run build` after editing the web app.

```sh
cargo install --locked --path crates/wisp-cli
cargo test --locked --workspace
```

[Architecture](docs/overhaul.md) · [Browser tests](web/tests/README.md) · [Agent guide](site/public/llms.txt)

## License

[MIT or Apache-2.0](Cargo.toml)
