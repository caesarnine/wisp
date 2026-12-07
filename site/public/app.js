(() => {
  const INSTALL_METHODS = {
    curl: {
      cmd: "curl -fsSL https://wisp.binal.pub/install.sh | sh",
      note: 'macOS & Linux (arm64, x86_64) · verifies SHA-256 · installs to <code>~/.local/bin/wisp</code>',
    },
    cargo: {
      cmd: "cargo install --git https://github.com/caesarnine/wisp.git wisp-cli",
      note: "Requires Rust 1.85+ (edition 2024) and git · installs to <code>~/.cargo/bin/wisp</code>",
    },
  };

  const SHOT_CAPTIONS = {
    web: "Browser UI embedded in the binary: sidebar grouped by machine, structured tool output, inline approvals, live model and review controls, and a split git diff viewer.",
    tui: "Terminal UI (wisp tui): adaptive ANSI palette, mouse and keyboard navigation, collapsed reasoning blocks, inline git diffs, and single-keystroke approvals.",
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

  // Install method toggle (curl | cargo)
  const installCmdEl = document.getElementById("install-cmd");
  const installNoteEl = document.getElementById("install-note");
  const copyInstallBtn = document.getElementById("btn-copy-install");
  let activeMethod = "curl";

  document.querySelectorAll("[data-install]").forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-install");
      if (!key || !INSTALL_METHODS[key]) return;
      activeMethod = key;
      document.querySelectorAll("[data-install]").forEach((el) => {
        const active = el === tab;
        el.classList.toggle("is-active", active);
        el.setAttribute("aria-selected", String(active));
      });
      if (installCmdEl) installCmdEl.textContent = INSTALL_METHODS[key].cmd;
      if (installNoteEl) installNoteEl.innerHTML = INSTALL_METHODS[key].note;
    });
  });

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

  document.querySelectorAll("[data-shot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-shot");
      if (!key || !shotPanels[key]) return;
      document.querySelectorAll("[data-shot]").forEach((el) => {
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
    });
  });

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
