(() => {
  const INSTALL_METHODS = {
    curl: {
      cmd: "curl -fsSL https://wisp.binal.pub/install.sh | sh",
      note: 'macOS &amp; Linux · run <code>wisp</code> to open Main chat',
    },
    cargo: {
      cmd: "cargo install --locked --git https://github.com/caesarnine/wisp.git wisp-cli",
      note: "Requires current stable Rust and Git · run <code>wisp</code> to open Main chat",
    },
  };

  const AGENT_PROMPT = [
    "Set up Wisp on this machine.",
    "1. Read https://wisp.binal.pub/llms.txt and check for an existing install.",
    "2. If needed, install with curl -fsSL https://wisp.binal.pub/install.sh | sh",
    "3. Run wisp --version and wisp doctor. Tell me which agents are ready and how to choose one as my lead in Main chat.",
    "4. Ask before changing sign-ins, pairing devices or granting access. Keep credentials and pairing links private.",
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

  function activateTabs(tabs, current) {
    tabs.forEach((tab) => {
      const selected = tab === current;
      tab.classList.toggle("is-active", selected);
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(tab.getAttribute("aria-controls"));
      if (panel) {
        panel.hidden = !selected;
        panel.classList.toggle("is-active", selected);
      }
    });
  }

  function bindTabKeys(tabs, activate, vertical) {
    tabs.forEach((tab, idx) => {
      tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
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

  // Copy a setup prompt for the operator’s existing agent.
  const onboardBtn = document.getElementById("btn-onboard-agent");
  const onboardCue = document.getElementById("onboard-cue");
  let onboardTimer = null;

  if (onboardBtn) {
    onboardBtn.addEventListener("click", async () => {
      if (!(await copyText(AGENT_PROMPT))) return showToast("Copy failed. See llms.txt for setup steps.");
      onboardBtn.classList.add("is-copied");
      if (onboardCue) onboardCue.textContent = "Copied";
      showToast("Setup prompt copied");
      clearTimeout(onboardTimer);
      onboardTimer = setTimeout(() => {
        onboardBtn.classList.remove("is-copied");
        if (onboardCue) onboardCue.innerHTML = 'Copy<span class="cue-extra"> prompt</span>';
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
    activateTabs(installTabs, tab);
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
      if (!ok) return showToast("Copy failed. Select the command to copy it.");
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

  // The checkout tour and workspace examples have independent tab groups.
  document.querySelectorAll("[data-gallery]").forEach((gallery) => {
    const tabs = Array.from(gallery.querySelectorAll('[role="tab"]'));
    tabs.forEach((tab) => tab.addEventListener("click", () => activateTabs(tabs, tab)));
    bindTabKeys(tabs, (tab) => activateTabs(tabs, tab), false);
  });

  const demo = document.getElementById("demo");
  if (demo?.showModal) {
    const video = demo.querySelector("video");
    const link = document.querySelector(".watch-demo");
    let ready;

    // Static hosting returns the entire MP4 for range requests. Give the player
    // a seekable local URL once per page, only after someone opens the demo.
    async function loadDemo() {
      video.controls = false;
      video.setAttribute("aria-busy", "true");
      try {
        const response = await fetch(link.href);
        if (!response.ok) throw new Error("Demo unavailable");
        video.src = URL.createObjectURL(await response.blob());
      } catch {
        video.src = link.href;
      } finally {
        video.removeAttribute("aria-busy");
        video.controls = true;
      }
    }

    link.addEventListener("click", async (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      demo.showModal();
      ready ??= loadDemo();
      await ready;
      if (demo.open) video.play().catch(() => {});
    });
    demo.addEventListener("close", () => video.pause());
    demo.addEventListener("click", (ev) => {
      if (ev.target === demo) demo.close();
    });
  }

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
    activateTabs(stepTabs, btn);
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
