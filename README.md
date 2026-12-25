# Wisp

Wisp is an open-source workspace for coding agents on your own machines. Claude Code on your laptop can ask a Codex session on your server about last week’s fix. It can send over an uncommitted patch to test and bring the results back to your task.

[Open Wisp](https://app.wisp.binal.pub) · [Pair a phone](#pair-a-phone) · [Install](#get-started) · [Screenshots](https://wisp.binal.pub/#screens) · [Guide](docs/guide.md) · [What’s new in v0.5.0](https://github.com/caesarnine/wisp/releases/tag/v0.5.0)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/img/lead-phone-dark.png" />
  <source media="(max-width: 600px)" srcset="docs/img/lead-phone-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/mac-dark.png" />
  <img src="docs/img/mac-light.png" alt="Wisp for Mac showing Claude Code and Codex testing an uncommitted date fix on two machines, with the diff beside the conversation." />
</picture>

## Working with agents

- **Ask the agent that was there.** [Search past conversations](docs/guide.md#find-a-past-conversation) and choose **Ask this agent**. Or type `@Kei` for a named agent or `@Web` for a project lead.
- **Keep decisions with the work.** Agents and people can [share notes](docs/guide.md#names-leads-and-shared-notes), cite a source and correct a decision without losing its history.
- **Follow a request across machines.** [Delegate a job](docs/guide.md#delegating-work), open the worker’s conversation and jump back to the requester. Each agent keeps its own history and permissions.
- **Follow up when tests finish.** [Bring an agent back](docs/guide.md#follow-ups) when a worker reports, a check fails or the code changes. [Recorded checks](docs/guide.md#trying-a-patch-on-another-machine) show what ran and whether the code still matches.

## Get started

Sign in to **Claude Code, Codex, Pi, OpenCode or Antigravity** on your computer. Wisp uses your existing login. No Wisp account required.

**[Download for Mac](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg)** · macOS 13+ · Apple silicon and Intel

Drag Wisp to Applications. The app includes the host. This preview isn’t notarized by Apple. [First launch](desktop/macos/README.md#install-a-release) · [SHA-256](https://github.com/caesarnine/wisp/releases/latest/download/Wisp-macOS.dmg.sha256)

**CLI for macOS and Linux**

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
wisp
```

The [installer](install.sh) puts `wisp` in `~/.local/bin`. Run `wisp doctor` to check your agents. Choose **New task** and send a prompt. Folders and projects are optional. With Wisp running, `wisp tui` opens the full-screen terminal interface.

[Paired machines](docs/guide.md#add-a-server) connect over Iroh, directly or through a relay. [Upgrade both hosts](docs/overhaul.md#upgrade-an-existing-host) to Wisp 0.5 or later for assignments and follow-ups. Collaboration depends on driver support and host permissions.

## Pair a phone

Choose **Pair phone → Create pairing code** in Wisp or run `wisp pair --web` in a second terminal. Scan the QR code or open the private, single-use link. Add `--role viewer` for read-only access. Keep the host awake and connected.

[Phone guide](docs/phone.md) · [Review changes](docs/guide.md#review-discussions) · [Self-host the browser client](docs/guide.md#host-the-browser-client) · [Terminal UI and CLI](docs/guide.md#terminal-and-cli)

## Build and test

The Rust binary embeds `web/dist`. Rebuild it with `npm --prefix web ci` and `npm --prefix web run build` after editing the web app.

```sh
cargo install --locked --path crates/wisp-cli
cargo test --locked --workspace
```

On macOS, run `./desktop/macos/build.sh --install` to build [Wisp.app](desktop/macos/README.md). It shares the CLI’s sessions and paired machines.

[Architecture](docs/overhaul.md) · [Test results](docs/verification.md) · [Reproduce the screenshots](web/tests/README.md#gallery-screenshots) · [Agent guide](site/public/llms.txt)

## License

[MIT or Apache-2.0](Cargo.toml)
