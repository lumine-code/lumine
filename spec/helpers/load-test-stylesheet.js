const style = document.createElement("style");
style.textContent = lumine.themes.loadStylesheet(
  lumine.themes.resolveStylesheet("../static/test-report"),
);
document.head.appendChild(style);

document.querySelector("html").style.overflow = "auto";
document.body.style.overflow = "auto";
