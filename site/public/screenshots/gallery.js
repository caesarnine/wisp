(() => {
  const viewer = document.querySelector("dialog");
  if (!viewer.showModal) return;

  const links = Array.from(document.querySelectorAll(".grid a"));
  const picture = viewer.querySelector("img");
  const title = document.querySelector("#current");
  const fullSize = document.querySelector("#original");
  const position = document.querySelector("#position");
  let index = 0;

  function show(i) {
    index = (i + links.length) % links.length;
    const link = links[index];
    const label = link.querySelector("span");
    const theme = label.querySelector("small");
    title.textContent = label.firstChild.textContent + (theme ? " · " + theme.textContent : "");
    position.textContent = (index + 1) + " / " + links.length;
    fullSize.href = link.href;
    picture.alt = link.querySelector("img").alt;
    picture.src = link.href;
  }

  links.forEach((link, i) => {
    link.setAttribute("aria-haspopup", "dialog");
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      show(i);
      viewer.showModal();
    });
  });

  document.querySelector("#prev").addEventListener("click", () => show(index - 1));
  document.querySelector("#next").addEventListener("click", () => show(index + 1));
  document.querySelector("#dismiss").addEventListener("click", () => viewer.close());
  viewer.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      show(index + (event.key === "ArrowLeft" ? -1 : 1));
    }
  });
})();
