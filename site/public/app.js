(() => {
  const INSTALL_METHODS = {
    curl: {
      cmd: "curl -fsSL https://wisp.binal.pub/install.sh | sh",
      note: 'macOS &amp; Linux (arm64, x86_64) · verifies SHA-256 · installs to <code>~/.local/bin/wisp</code>',
    },
    cargo: {
      cmd: "cargo install --git https://github.com/caesarnine/wisp.git wisp-cli",
      note: "Requires Rust 1.85+ (edition 2024) and git · installs to <code>~/.cargo/bin/wisp</code>",
    },
  };

  const SHOT_CAPTIONS = {
    web: "Embedded browser studio: machines and unread completions in the sidebar, unified and split git diffs with inline comments, live model and review controls, and inline tool approvals.",
    tui: "Native terminal UI (wisp tui): adaptive ANSI palette, Ctrl+K fuzzy session switcher, live / and @file autocomplete, inline git diffs, and single-keystroke approvals.",
  };

  const AGENT_PROMPT = [
    "Install and verify wisp on this machine:",
    "1. Read https://wisp.binal.pub/llms.txt",
    "2. Run: curl -fsSL https://wisp.binal.pub/install.sh | sh",
    "3. Run: wisp doctor",
    "4. Report installed coding agents (Claude Code, Codex, Pi, OpenCode) and whether any need authentication.",
  ].join("\n");

  const toastEl = document.getElementById("toast");
  let toastTimer = null;

  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("is-visible");
    }, 1800);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } finally {
        ta.remove();
      }
      return ok;
    }
  }

  function bindTabArrows(tabs, activate) {
    tabs.forEach((tab, idx) => {
      tab.addEventListener("keydown", (ev) => {
        if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
        ev.preventDefault();
        const delta = ev.key === "ArrowRight" ? 1 : -1;
        const next = tabs[(idx + delta + tabs.length) % tabs.length];
        if (!next) return;
        next.focus();
        activate(next);
      });
    });
  }

  // Install method toggle (curl | cargo)
  const installCmdEl = document.getElementById("install-cmd");
  const installNoteEl = document.getElementById("install-note");
  const copyInstallBtn = document.getElementById("btn-copy-install");
  const installTabs = Array.from(document.querySelectorAll("[data-install]"));
  let activeMethod = "curl";

  function activateInstall(tab) {
    const key = tab.getAttribute("data-install");
    if (!key || !INSTALL_METHODS[key]) return;
    activeMethod = key;
    installTabs.forEach((el) => {
      const active = el === tab;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", String(active));
    });
    if (installCmdEl) installCmdEl.textContent = INSTALL_METHODS[key].cmd;
    if (installNoteEl) installNoteEl.innerHTML = INSTALL_METHODS[key].note;
  }

  installTabs.forEach((tab) => {
    tab.addEventListener("click", () => activateInstall(tab));
  });
  bindTabArrows(installTabs, activateInstall);

  if (copyInstallBtn) {
    copyInstallBtn.addEventListener("click", async () => {
      const ok = await copyText(INSTALL_METHODS[activeMethod].cmd);
      if (!ok) return;
      copyInstallBtn.textContent = "Copied";
      copyInstallBtn.classList.add("is-copied");
      showToast("Install command copied");
      setTimeout(() => {
        copyInstallBtn.textContent = "Copy";
        copyInstallBtn.classList.remove("is-copied");
      }, 1500);
    });
  }

  // Copy agent setup prompt
  const agentPromptBtn = document.getElementById("btn-copy-agent-prompt");
  if (agentPromptBtn) {
    agentPromptBtn.addEventListener("click", async () => {
      if (await copyText(AGENT_PROMPT)) {
        showToast("Setup prompt copied");
      }
    });
  }

  // Hero screenshot switcher (Web UI | Terminal UI)
  const captionEl = document.getElementById("showcase-caption");
  const shotPanels = {
    web: document.getElementById("shot-web"),
    tui: document.getElementById("shot-tui"),
  };
  const shotTabs = Array.from(document.querySelectorAll("[data-shot]"));

  function activateShot(btn) {
    const key = btn.getAttribute("data-shot");
    if (!key || !shotPanels[key]) return;
    shotTabs.forEach((el) => {
      const active = el === btn;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", String(active));
    });
    Object.entries(shotPanels).forEach(([name, panel]) => {
      if (!panel) return;
      const show = name === key;
      panel.hidden = !show;
      panel.classList.toggle("is-active", show);
    });
    if (captionEl && SHOT_CAPTIONS[key]) {
      captionEl.textContent = SHOT_CAPTIONS[key];
    }
  }

  shotTabs.forEach((btn) => {
    btn.addEventListener("click", () => activateShot(btn));
  });
  bindTabArrows(shotTabs, activateShot);

  // Click-to-copy command rows
  document.querySelectorAll(".cmd-row[data-copy]").forEach((row) => {
    row.addEventListener("click", async () => {
      const cmd = row.getAttribute("data-copy");
      if (!cmd) return;
      if (!(await copyText(cmd))) return;
      const state = row.querySelector(".cmd-state");
      row.classList.add("is-copied");
      if (state) state.textContent = "Copied";
      showToast(`Copied: ${cmd}`);
      setTimeout(() => {
        row.classList.remove("is-copied");
        if (state) state.textContent = "Copy";
      }, 1400);
    });
  });
})();
