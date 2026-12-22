const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform);

export function shortcut(key: string, shift = false) {
  return (apple ? "⌘ " : "Ctrl ") + (shift ? (apple ? "⇧ " : "Shift ") : "") + key;
}
