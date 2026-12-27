// Runs in WebKit's isolated client world, on the main Wisp document only.
// The page cannot invoke app actions. Only theme and a count cross into Swift.
(() => {
  const root = document.getElementById("root");
  if (!root) return;
  let last = "";
  let attention;
  const send = () => {
    // Use the global count even with no sidebar. Older hosts display
    // "2 of 5" when filtered, so keep reading the last number there.
    const text = attention?.getAttribute("data-wisp-inbox-count") ??
      attention?.querySelector(".row-count")?.textContent ?? "";
    const count = Number(text.match(/\d+$/)?.[0] || 0);
    const dark = document.documentElement.dataset.theme === "dark";
    const state = JSON.stringify({ dark, count });
    if (last !== state) {
      window.webkit.messageHandlers.appearance.postMessage({ dark, count });
      last = state;
    }
  };
  const changes = new MutationObserver(send);
  const watch = () => {
    if (attention?.isConnected) return;
    const next = root.querySelector("[data-wisp-inbox-count]") || root.querySelector("[data-attention]");
    if (next === attention) return;
    attention = next;
    changes.disconnect();
    if (attention) changes.observe(attention, attention.hasAttribute("data-wisp-inbox-count")
      ? { attributes: true, attributeFilter: ["data-wisp-inbox-count"] }
      : { childList: true, characterData: true, subtree: true });
    send();
  };
  new MutationObserver(watch).observe(root, { childList: true, subtree: true });
  new MutationObserver(send).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  watch();
  send();

  // Reuse Wisp's own keyboard and button handlers, including its checks for
  // read-only hosts, open dialogs, permissions and unsent drafts.
  window.wispCommand = (action) => {
    if (document.querySelector("dialog[open], #wisp-auth-token")) return false;
    function key(key, shiftKey = false, metaKey = true) {
      return !document.body.dispatchEvent(new KeyboardEvent("keydown", {
        key, shiftKey, metaKey, bubbles: true, cancelable: true
      }));
    }
    switch (action) {
      case "new": return key("n");
      case "palette": return key("k");
      case "messages": return key("f", true);
      case "find": return key("f");
      case "files": return key("p");
      case "changes": return key("d", true);
      case "sidebar": return key("\\");
      case "shortcuts": return key("?", true, false);
    }
    const destination = { attention: "inbox", home: "home", manager: "manager", machines: "machines" }[action];
    if (destination && root.querySelector("[data-wisp-inbox-count]")) {
      return !window.dispatchEvent(new Event("wisp-open-" + destination, { cancelable: true }));
    }
    const target = {
      attention: "[data-attention]",
      machines: 'button[aria-label="Machines"]',
      pair: 'button[aria-label="Pair phone"]',
      theme: 'button[aria-label="Toggle theme"]'
    }[action];
    if (!target) return false;
    const item = root.querySelector(target);
    if (item) item.click();
    else if (root.querySelector('button[aria-label="Show sidebar"]')) {
      key("\\");
      // A hidden window may have animation frames suspended.
      setTimeout(() => root.querySelector(target)?.click(), 0);
    } else return false;
    return true;
  };
})();
