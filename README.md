# Wisp

Wisp brings the coding agents on your machines into one workspace. Give each project a Manager, ask for a briefing across projects and answer a blocked worker from your phone. Your agents run on your own computers with their existing logins.

**[Download for Mac](https://github.com/caesarnine/wisp/releases/download/v0.5.0%2Bmanagers.1/Wisp-0.5.0-macOS.zip)** · [Install the CLI](#get-started) · [Open Wisp](https://app.wisp.binal.pub/) · [Guide](docs/guide.md) · [What’s new in the Managers build](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/img/home-phone-dark.png" />
  <source media="(max-width: 600px)" srcset="docs/img/home-phone-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/home-dark.png" />
  <img src="docs/img/home-light.png" alt="Home with six Managers, two outstanding questions and two reviews across three connected machines." />
</picture>

[Browse all 63 screenshots](https://wisp.binal.pub/screenshots/) · [Manage a release from your phone](docs/evidence/management/README.md)

## Working with agents

- **Start on Home.** Scan recent results, open decisions and work in progress. Ask your personal Manager “What changed overnight and what needs my attention?”
- **Answer once in Inbox.** A question forwarded through several Managers leads back to the worker who asked. [Reply from your phone](docs/phone.md) and see the answer on your Mac. Inbox keeps a record of resolved questions and reviewed reports.
- **Give a project a Manager.** Keep its name, instructions, knowledge and assignments when you [start another conversation](docs/guide.md#create-your-first-manager). Find earlier chats by search. `@Kei` addresses a named agent and `@Web` finds the Web project’s Manager.
- **Set up once.** [Save an environment](docs/guide.md#save-an-environment) with a machine, folders, model, permissions, setup and checks. Choose a [model and effort](docs/guide.md#choose-a-model-and-approval-mode) from the host’s catalog. Start without a repository for planning.
- **Direct work across hosts.** Consult an existing Manager, assign an objective or start an isolated worker. [Follow a three-level assignment](docs/evidence/management/README.md) back to the person who needs your answer. Each conversation keeps its own drafts and permissions.
- **Review the evidence.** Inspect [recorded checks](docs/guide.md#verify-and-deliver-work), open the patch or send it to another machine. Opt into bounded repairs, draft pull requests and CI monitoring per environment. The host keeps working after you close the browser.

**Upgrading from the preview?** The [Managers build](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1) and the earlier preview both report 0.5.0. Look for **Home** and **Managers** in the sidebar. If you still see the previous interface, [upgrade participating hosts](docs/overhaul.md#upgrade-an-existing-host) when their work can pause.

## Get started

Sign in to **Claude Code, Codex, Pi, OpenCode or Antigravity** on your computer. Wisp uses your existing login. No Wisp account required.

**[Wisp for Mac · Managers build](https://github.com/caesarnine/wisp/releases/download/v0.5.0%2Bmanagers.1/Wisp-0.5.0-macOS.zip)** · macOS 13+ · Apple silicon and Intel

Open the ZIP, drag **Wisp** to **Applications** and open it there. The app includes the host, is signed with Developer ID and is notarized by Apple. [Mac installation guide](desktop/macos/README.md#install-a-release) · [SHA-256](https://github.com/caesarnine/wisp/releases/download/v0.5.0%2Bmanagers.1/Wisp-0.5.0-macOS.zip.sha256)

**CLI for macOS and Linux**

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
wisp
```

The [installer](install.sh) puts the latest release in `~/.local/bin`. To pin the Managers build, use `sh -s -- --version v0.5.0+managers.1` after the pipe. Run `wisp doctor` to check your agents. With Wisp running, `wisp tui` opens the full-screen terminal interface.

On Home, choose **[New Manager](docs/guide.md#create-your-first-manager)** to name a project owner or **New task** for a one-off prompt. Folders are optional. [Paired machines](docs/guide.md#add-a-server) connect over Iroh, directly or through a relay. Collaboration depends on driver support and host permissions.

## Pair a phone

Choose **Pair phone → Create pairing code** in Wisp or run `wisp pair --web` in a second terminal. Scan the QR code or open the private, single-use link. Add `--role viewer` for read-only access. Keep the host awake and connected.

[Phone guide](docs/phone.md) · [Review changes](docs/guide.md#review-discussions) · [Self-host the browser client](docs/guide.md#host-the-browser-client) · [Terminal UI and CLI](docs/guide.md#terminal-and-cli)

## Build and test

The Rust binary embeds `web/dist`. Rebuild it with `npm --prefix web ci` and `npm --prefix web run build` after editing the web app.

```sh
cargo build --locked -p wisp-cli
npm --prefix web run test:unit
cargo test --locked --workspace
```

For a first installation, use `cargo install --locked --path crates/wisp-cli` or build [Wisp.app](desktop/macos/README.md) on macOS. The app shares the CLI’s sessions and paired machines. For a disposable trial, follow the [local test instructions](web/tests/README.md#managers-and-execution).

[Architecture](docs/overhaul.md) · [Test results](docs/verification.md) · [Reproduce the screenshots](web/tests/README.md#managers-and-execution) · [Agent guide](site/public/llms.txt)

## License

[MIT or Apache-2.0](Cargo.toml)
