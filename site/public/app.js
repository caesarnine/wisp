(() => {
  const $ = (selector) => document.querySelector(selector);
  const notice = $("#notice");
  let timeout;
  function announce(text) {
    clearTimeout(timeout);
    notice.textContent = text;
    timeout = setTimeout(() => {
      notice.textContent = "";
    }, 3000);
  }

  // Each switch also works with a keyboard. Buttons stay native so a
  // touch user or a screen reader can activate any option directly.
  function group(key, select) {
    const items = Array.from(document.querySelectorAll("[data-" + key + "]"));
    const activate = (value) => {
      for (const button of items) button.setAttribute("aria-pressed", String(button.dataset[key] === value));
      select(value);
    };
    items.forEach((button, i) => {
      button.addEventListener("click", () => activate(button.dataset[key]));
      button.addEventListener("keydown", (event) => {
        const keys = {
          ArrowLeft: (i + items.length - 1) % items.length,
          ArrowRight: (i + 1) % items.length,
          Home: 0,
          End: items.length - 1,
        };
        const target = items[keys[event.key]];
        if (!target) return;
        event.preventDefault();
        target.focus();
        target.click();
      });
    });
  }

  const wide = $(".shot.wide");
  const phone = $(".shot.phone");
  const caption = $("#caption");
  const views = {
    collaboration: {
      desktop: ["home", wide.querySelector("img").alt],
      phone: ["home-phone", phone.querySelector("img").alt],
      caption: caption.textContent,
    },
    memory: {
      desktop: [
        "memory",
        "A keyboard reviewer’s observation and its correction beside the conversation that led to it.",
      ],
      phone: [
        "memory-phone",
        "Two revisions of a shared note with the original author, source and reason for the correction.",
      ],
      caption:
        "Keep decisions with a task, project or agent. Correct a shared note without losing the original wording or its source.",
    },
    delegation: {
      desktop: [
        "reviewers",
        "A project lead’s accessibility review and the nested contrast check that blocked it on another machine.",
      ],
      phone: [
        "reviewers-phone",
        "A blocked report comes back to the lead with a link to open the worker’s conversation.",
      ],
      caption:
        "Follow a review from the project Manager to the worker doing the check. Open either conversation to see what’s blocked.",
    },
    followups: {
      desktop: [
        "followups",
        "One follow-up delivered to Codex with the results of both Test and Build on studio.",
      ],
      phone: [
        "followups-phone",
        "Selecting two running checks and asking the agent to report the results together.",
      ],
      caption:
        "Ask an agent to return when checks finish or a worker needs help. The host keeps watch after you close the browser.",
    },
    terminal: {
      desktop: [
        "terminal",
        "A desktop terminal reattached to the shell used on the phone, showing a Git diff and a passing test.",
      ],
      phone: [
        "terminal-phone",
        "The host shell on a phone with the renewal test result, arrow keys, Control and Escape.",
      ],
      caption:
        "Start a shell on your phone and reopen it on your Mac. The process and scrollback stay on the host.",
    },
  };
  let active = views.collaboration;
  const system = matchMedia("(prefers-color-scheme: dark)");
  const theme = $(".theme");
  const root = document.documentElement;
  function render(link, [name, alt], dark) {
    const suffix = dark ? "-dark" : "-light";
    // Returning visitors may still have the preview gallery cached for a day.
    // Home has new filenames, so keep its URLs identical to the HTML.
    const version = active === views.collaboration ? "" : "?v=managers.1";
    const src = "./img/" + name + suffix + ".png" + version;
    const img = link.querySelector("img");
    link.href = src;
    img.alt = alt;
    // Keep the default picture intact for the first paint. Removing its
    // dark source can trigger an unnecessary download of the light screenshot.
    const source = link.querySelector("source");
    if (source && source.getAttribute("srcset") !== src) source.srcset = src;
    if (img.getAttribute("src") !== src) img.src = src;
  }
  function update() {
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : system.matches;
    theme.setAttribute("aria-pressed", String(dark));
    theme.querySelector("use").setAttribute("href", dark ? "#sun" : "#moon");
    render(wide, active.desktop, dark);
    render(phone, active.phone, dark);
    if (caption.textContent !== active.caption) caption.textContent = active.caption;
  }
  theme.addEventListener("click", () => {
    const next = theme.getAttribute("aria-pressed") === "true" ? "light" : "dark";
    if (system.matches === (next === "dark")) delete root.dataset.theme;
    else root.dataset.theme = next;
    update();
  });
  system.addEventListener("change", update);
  theme.hidden = false;
  group("view", (key) => {
    active = views[key];
    update();
  });
  update();
  $(".switcher").hidden = false;

  const dialog = $("#viewer");
  const zoom = $(".zoom");
  const full = zoom.querySelector("img");
  function enlarge(link) {
    full.alt = link.querySelector("img").alt;
    full.src = link.href;
    dialog.showModal();
    dialog.scrollTo(0, 0);
  }
  if (dialog.showModal) {
    for (const link of [wide, phone]) {
      link.setAttribute("aria-haspopup", "dialog");
      link.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        enlarge(link);
      });
    }
    $(".expand").addEventListener("click", () => enlarge(wide));
    $(".close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    zoom.addEventListener("click", (event) => {
      const on = zoom.getAttribute("aria-pressed") !== "true";
      const box = full.getBoundingClientRect();
      const x = event.detail ? (event.clientX - box.left) / box.width : 0.5;
      const y = event.detail ? (event.clientY - box.top) / box.height : 0.5;
      zoom.setAttribute("aria-pressed", String(on));
      dialog.scrollTo(full.width * x - dialog.clientWidth / 2, full.height * y - dialog.clientHeight / 2);
    });
    dialog.addEventListener("close", () => zoom.setAttribute("aria-pressed", "false"));
  } else {
    $(".expand").hidden = true;
  }

  // Keep old links useful, including direct links from the repository.
  function follow(fragment) {
    const alias = { "#workflow": "screens", "#how": "screens", "#phone": "pair" };
    const item = document.getElementById(alias[fragment] || fragment.slice(1));
    if (!item) return;
    if (item.tagName === "DETAILS") {
      item.open = true;
      item.querySelector("summary").focus({ preventScroll: true });
      item.scrollIntoView({ block: "start" });
    } else if (fragment in alias) item.scrollIntoView();
  }
  for (const link of document.querySelectorAll('a[href^="#"]')) {
    link.addEventListener("click", () => follow(link.hash));
  }
  window.addEventListener("hashchange", () => follow(location.hash));
  follow(location.hash);

  const command = $("#install-cmd");
  const note = $("#install-note");
  const installer = [...note.childNodes];
  const methods = {
    curl: [command.textContent, note.textContent],
    cargo: [
      "cargo install --locked --git https://github.com/caesarnine/wisp.git wisp-cli",
      "Build the public repository with Git and a current Rust toolchain.",
    ],
    agent: [
      "Help me install Wisp on this machine. Read https://wisp.binal.pub/llms.txt and review the installer with me. After installation, run wisp doctor and tell me which local agents are ready.",
      "Paste these instructions into a coding agent you trust.",
    ],
  };
  group("install", (method) => {
    command.parentElement.toggleAttribute("data-agent", method === "agent");
    command.textContent = methods[method][0];
    if (method === "curl") note.replaceChildren(...installer);
    else note.textContent = methods[method][1];
  });
  $(".methods").hidden = false;
  for (const button of document.querySelectorAll("[data-copy]")) {
    button.hidden = false;
    let reset;
    button.addEventListener("click", async () => {
      const source = document.getElementById(button.dataset.copy);
      try {
        await navigator.clipboard.writeText(source.textContent);
        const icon = button.querySelector("use");
        icon.setAttribute("href", "#check");
        clearTimeout(reset);
        reset = setTimeout(() => icon.setAttribute("href", "#copy"), 1900);
        announce("Copied to clipboard");
      } catch {
        const range = document.createRange();
        range.selectNodeContents(source);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        announce("Text selected. Use Copy on your device.");
      }
    });
  }
})();
