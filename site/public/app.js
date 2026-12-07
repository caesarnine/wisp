const ONBOARD_PROMPT = `Install and set up wisp for me by reading https://wisp.binal.pub/llms.txt and running:
  curl -fsSL https://wisp.binal.pub/install.sh | sh
Then run \`wisp doctor\` to verify my installed coding agents (Claude Code, Codex, Pi, OpenCode) and tell me how to start the web UI or pair a remote server.`;

const WALKTHROUGH_STEPS = {
  start: {
    title: "wisp · @macbook",
    cmd: "wisp && wisp agents",
    html: `<span class="t-p">$</span> <span class="t-bold">wisp</span>
<span class="t-dim">Starting wisp · Web UI at http://127.0.0.1:7420/</span>
<span class="t-ok">✓</span> Listening on Iroh QUIC (<span class="t-dim">e24e1bedf4386b</span>)

<span class="t-p">$</span> <span class="t-bold">wisp agents</span>
<span class="t-dim">MACHINE     AGENT   STATUS     VERSION  MODELS</span>
@macbook    claude  <span class="t-ok">✓ ready</span>    2.1.337  7
            codex   <span class="t-ok">✓ ready</span>    0.174.0  8
            pi      <span class="t-ok">✓ ready</span>    0.55.3   8
            acp     <span class="t-dim">– optional</span> -        custom`,
  },
  pair: {
    title: "wisp add-node ubuntu@gpu-box",
    cmd: "wisp add-node ubuntu@gpu-box",
    html: `<span class="t-p">$</span> <span class="t-bold">wisp add-node ubuntu@gpu-box</span>
<span class="t-dim">→ Installing latest wisp on ubuntu@gpu-box…</span>
<span class="t-dim">→ Exchanging mutual Ed25519 keys over QUIC…</span>
<span class="t-ok">✓</span> Paired with <span class="t-bold">@gpu-box</span> (<span class="t-dim">7e5c4b9af19328</span>)

<span class="t-p">$</span> <span class="t-bold">wisp peers</span>
<span class="t-dim">MACHINE    STATUS  ROLE   AGENTS</span>
macbook    <span class="t-ok">local</span>   owner  claude, codex, pi
gpu-box    <span class="t-ok">online</span>  owner  claude, codex, pi, acp`,
  },
  drain: {
    title: "wisp drain gpu-box",
    cmd: "wisp drain gpu-box",
    html: `<span class="t-p">$</span> <span class="t-bold">wisp drain gpu-box</span>
<span class="t-dim">→ Packing native rollouts &amp; git diffs…</span>
  <span class="t-ok">✓</span> ses_01j9a4 <span class="t-bold">Auth refactor</span>  <span class="t-p">full context</span>
  <span class="t-ok">✓</span> ses_01j9b1 <span class="t-bold">Fix migrations</span> <span class="t-p">full context</span>
  <span class="t-ok">✓</span> ses_01j9c8 <span class="t-bold">Benchmark pass</span> <span class="t-p">full context</span>

<span class="t-ok">Moved 3 sessions from @macbook → @gpu-box.</span>
<span class="t-dim">Safe to close your laptop.</span>`,
  },
  approve: {
    title: "wisp config · approvals & preview",
    cmd: "wisp config ses_01j9b1 --mode auto",
    html: `<span class="t-p">$</span> <span class="t-bold">wisp config ses_01j9b1 --mode auto</span>
<span class="t-ok">✓</span> Updated ses_01j9b1 (codex) → mode: <span class="t-p">auto</span>

<span class="t-warn">▲ Approval requested</span> <span class="t-dim">(@gpu-box · codex)</span>
  "Allow wisp/wisp_spawn on @macbook?"
  <span class="t-ok">[Allow Once]</span>  <span class="t-p">[Allow Session]</span>  <span class="t-err">[Deny]</span>

<span class="t-p">$</span> <span class="t-bold">wisp forward gpu-box 5173</span>
<span class="t-ok">✓</span> Preview → <span class="t-bold">localhost:7420/preview/@gpu-box/5173</span>`,
  },
};

const COMMAND_GROUPS = {
  daily: [
    { cmd: "wisp", desc: "Start (or attach) and open the web UI" },
    { cmd: "wisp tui", desc: "Open the ratatui terminal client" },
    { cmd: "wisp spawn --driver claude --mode auto", desc: "Start a session in Auto review mode" },
    { cmd: "wisp config <id> --model opus --mode ask", desc: "Switch model, effort, or review mode live" },
    { cmd: "wisp doctor", desc: "Check agents, sign-in state, and phone URLs" },
    { cmd: "wisp service install", desc: "Run wisp automatically in the background" },
  ],
  mesh: [
    { cmd: "wisp add-node ubuntu@gpu-box", desc: "Install, start, and pair a remote server over SSH" },
    { cmd: "wisp pair", desc: "Print a single-use invite & one-line server bootstrap" },
    { cmd: "wisp spawn --node gpu-box --driver codex", desc: "Launch a session directly on a paired server" },
    { cmd: "wisp move <id> --to gpu-box", desc: "Teleport one live session + git diff to another box" },
    { cmd: "wisp drain gpu-box", desc: "Move all local sessions to a server before sleeping" },
    { cmd: "wisp forward gpu-box 5173", desc: "Preview a remote dev server locally or on your phone" },
  ],
  git: [
    { cmd: "wisp spawn --worktree --branch feat/auth", desc: "Isolate an agent in its own fresh git worktree" },
    { cmd: "wisp diff <id>", desc: "Inspect uncommitted changes in a session workspace" },
    { cmd: "wisp commit <id> -m \"Fix auth flow\"", desc: "Commit changes directly in a remote or local session" },
    { cmd: "wisp pull <id>", desc: "Pull a remote or worktree session's diff into your local repo" },
    { cmd: "wisp fork <id> --driver codex --mode bypass", desc: "Fork any conversation onto another agent or review mode" },
  ],
  fleet: [
    { cmd: "wisp agents --check-updates", desc: "Compare installed vs. latest versions across nodes" },
    { cmd: "wisp upgrade all --node all", desc: "Upgrade Claude, Codex, Pi & OpenCode fleet-wide" },
    { cmd: "wisp setup codex --node gpu-box", desc: "Install, upgrade, or OAuth sign in over P2P" },
    { cmd: "wisp msg <from> <to> \"Review\" --attach-workspace", desc: "Message another session with uncommitted diff" },
    { cmd: "wisp up --remote", desc: "Turn on QR-authenticated phone access" },
  ],
};

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.setAttribute("aria-hidden", "false");
  el.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("visible");
    el.setAttribute("aria-hidden", "true");
  }, 2400);
}

async function copyText(text, toastMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(toastMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast(toastMsg);
    } catch {
      showToast("Could not copy automatically");
    }
    ta.remove();
  }
}

function wireCopyTriggers() {
  document.querySelectorAll("[data-copy-onboard]").forEach((btn) => {
    btn.addEventListener("click", () => copyText(ONBOARD_PROMPT, "Setup prompt copied"));
  });

  document.querySelectorAll("[data-copy-text]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const text = btn.getAttribute("data-copy-text") || "";
      const msg = btn.getAttribute("data-copy-toast") || "Copied to clipboard";
      copyText(text, msg);
    });
  });
}

function wireWalkthrough() {
  const buttons = Array.from(document.querySelectorAll("[data-step]"));
  const titleEl = document.getElementById("term-title");
  const bodyEl = document.getElementById("term-body");
  const copyBtn = document.getElementById("term-copy-btn");
  if (!buttons.length || !titleEl || !bodyEl) return;

  let currentCmd = WALKTHROUGH_STEPS.start.cmd;

  function selectStep(key) {
    const step = WALKTHROUGH_STEPS[key];
    if (!step) return;
    currentCmd = step.cmd;
    titleEl.textContent = step.title;
    bodyEl.innerHTML = step.html;
    buttons.forEach((b) => {
      const active = b.getAttribute("data-step") === key;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  buttons.forEach((btn, idx) => {
    btn.addEventListener("click", () => selectStep(btn.getAttribute("data-step")));
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault();
        const next = buttons[(idx + 1) % buttons.length];
        next.focus();
        selectStep(next.getAttribute("data-step"));
      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        const prev = buttons[(idx - 1 + buttons.length) % buttons.length];
        prev.focus();
        selectStep(prev.getAttribute("data-step"));
      }
    });
  });

  if (copyBtn) {
    copyBtn.addEventListener("click", () => copyText(currentCmd, "Command copied"));
  }

  selectStep("start");
}

function wireDeckScroll() {
  const deck = document.getElementById("feature-deck");
  const prev = document.getElementById("deck-prev");
  const next = document.getElementById("deck-next");
  if (!deck || !prev || !next) return;

  const stepAmount = () => {
    const card = deck.querySelector(".deck-card");
    return card ? card.getBoundingClientRect().width + 20 : 364;
  };

  prev.addEventListener("click", () => {
    deck.scrollBy({ left: -stepAmount(), behavior: "smooth" });
  });
  next.addEventListener("click", () => {
    deck.scrollBy({ left: stepAmount(), behavior: "smooth" });
  });
}

function wireCommandTabs() {
  const tabs = Array.from(document.querySelectorAll("[data-cmd-tab]"));
  const card = document.getElementById("cmd-card");
  if (!tabs.length || !card) return;

  function render(key) {
    const rows = COMMAND_GROUPS[key] || [];
    card.innerHTML = "";
    for (const row of rows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cmd-row";
      btn.title = "Click to copy command";

      const code = document.createElement("code");
      code.className = "cmd-code";
      code.textContent = row.cmd;

      const desc = document.createElement("span");
      desc.className = "cmd-desc";
      desc.textContent = row.desc;

      btn.append(code, desc);
      btn.addEventListener("click", () => copyText(row.cmd, "Command copied"));
      card.appendChild(btn);
    }

    tabs.forEach((t) => {
      const active = t.getAttribute("data-cmd-tab") === key;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  tabs.forEach((t) => {
    t.addEventListener("click", () => render(t.getAttribute("data-cmd-tab")));
  });

  render("daily");
}

wireCopyTriggers();
wireWalkthrough();
wireDeckScroll();
wireCommandTabs();
