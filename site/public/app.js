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
    web: "Browser UI on 127.0.0.1:7420 (or direct over Iroh at app.wisp.binal.pub): Inbox & Machines views, live plan checklists, context usage and compaction, interactive questions, image uploads, inline diff comments, and integrated terminal.",
    tui: "wisp tui (or wisp tui --vim): start typing immediately to compose, docked plan bar ([L] / Ctrl+X L), context usage and /compact, responsive split diffs, Ctrl+K palette, Ctrl+X chords, and Ctrl+G $EDITOR compose.",
  };

  const AGENT_PROMPT = [
    "Install and verify wisp on this machine:",
    "1. Read https://wisp.binal.pub/llms.txt",
    "2. Run: curl -fsSL https://wisp.binal.pub/install.sh | sh",
    "3. Run: wisp doctor",
    "4. Report installed coding agents (Claude Code, Codex, Antigravity, Pi, OpenCode) and whether any need authentication.",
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

  function bindTabKeys(tabs, activate, vertical) {
    tabs.forEach((tab, idx) => {
      tab.addEventListener("keydown", (ev) => {
        const nextKey = vertical ? "ArrowDown" : "ArrowRight";
        const prevKey = vertical ? "ArrowUp" : "ArrowLeft";
        let targetIdx = null;
        if (ev.key === nextKey || (!vertical && ev.key === "ArrowDown") || (vertical && ev.key === "ArrowRight")) {
          targetIdx = (idx + 1) % tabs.length;
        } else if (ev.key === prevKey || (!vertical && ev.key === "ArrowUp") || (vertical && ev.key === "ArrowLeft")) {
          targetIdx = (idx - 1 + tabs.length) % tabs.length;
        } else if (ev.key === "Home") {
          targetIdx = 0;
        } else if (ev.key === "End") {
          targetIdx = tabs.length - 1;
        }
        if (targetIdx === null) return;
        ev.preventDefault();
        const next = tabs[targetIdx];
        if (!next) return;
        next.focus();
        activate(next);
      });
    });
  }

  // Primary CTA: Onboard your agent (copies llms.txt setup prompt)
  const onboardBtn = document.getElementById("btn-onboard-agent");
  const onboardLabel = document.getElementById("onboard-label");
  let onboardTimer = null;

  if (onboardBtn) {
    onboardBtn.addEventListener("click", async () => {
      if (!(await copyText(AGENT_PROMPT))) return;
      onboardBtn.classList.add("is-copied");
      if (onboardLabel) onboardLabel.textContent = "Copied";
      showToast("Agent setup prompt copied");
      clearTimeout(onboardTimer);
      onboardTimer = setTimeout(() => {
        onboardBtn.classList.remove("is-copied");
        if (onboardLabel) onboardLabel.textContent = "Onboard your agent";
      }, 1700);
    });
  }

  // Inline install pill + curl/cargo toggle
  const installCmdEl = document.getElementById("install-cmd");
  const installNoteEl = document.getElementById("install-note");
  const installPillBtn = document.getElementById("btn-copy-install");
  const installStateEl = document.getElementById("install-copy-state");
  const installTabs = Array.from(document.querySelectorAll("[data-install]"));
  let activeMethod = "curl";
  let installTimer = null;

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
  bindTabKeys(installTabs, activateInstall, false);

  if (installPillBtn) {
    installPillBtn.addEventListener("click", async () => {
      const ok = await copyText(INSTALL_METHODS[activeMethod].cmd);
      if (!ok) return;
      installPillBtn.classList.add("is-copied");
      if (installStateEl) installStateEl.textContent = "Copied";
      showToast("Install command copied");
      clearTimeout(installTimer);
      installTimer = setTimeout(() => {
        installPillBtn.classList.remove("is-copied");
        if (installStateEl) installStateEl.textContent = "Copy";
      }, 1500);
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
  bindTabKeys(shotTabs, activateShot, false);

  // Interactive 4-step CLI walkthrough
  const stepTabs = Array.from(document.querySelectorAll(".step-btn[data-step]"));
  const terminalCmdLabel = document.getElementById("terminal-cmd-label");
  const terminalCopyBtn = document.getElementById("btn-copy-terminal");
  let activeStepCmd = stepTabs[0]?.getAttribute("data-cmd") || "";
  let terminalCopyTimer = null;

  function activateStep(btn) {
    const stepId = btn.getAttribute("data-step");
    if (!stepId) return;
    activeStepCmd = btn.getAttribute("data-cmd") || "";
    stepTabs.forEach((el) => {
      const active = el === btn;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", String(active));
      const panelId = el.getAttribute("aria-controls");
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel) {
        panel.hidden = !active;
        panel.classList.toggle("is-active", active);
      }
    });
    if (terminalCmdLabel) {
      terminalCmdLabel.textContent = activeStepCmd;
    }
  }

  stepTabs.forEach((btn) => {
    btn.addEventListener("click", () => activateStep(btn));
  });
  bindTabKeys(stepTabs, activateStep, true);

  if (terminalCopyBtn) {
    terminalCopyBtn.addEventListener("click", async () => {
      if (!activeStepCmd) return;
      if (!(await copyText(activeStepCmd))) return;
      terminalCopyBtn.textContent = "Copied";
      terminalCopyBtn.classList.add("is-copied");
      showToast("Command copied");
      clearTimeout(terminalCopyTimer);
      terminalCopyTimer = setTimeout(() => {
        terminalCopyBtn.textContent = "Copy";
        terminalCopyBtn.classList.remove("is-copied");
      }, 1500);
    });
  }
})();
