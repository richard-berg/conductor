// The fragment keeps a chosen window with the page when bookmarked or
// opened in another tab, without changing the server's page routes.
const dashboardWindow = (() => {
  const presets = {
    "1h": [60, 5],
    "5h": [300, 15],
    "24h": [1440, 60],
    "7d": [10080, 360],
    "30d": [43200, 1440],
  };
  const links = document.querySelectorAll("nav a");
  const picker = document.querySelector(".range");
  let range;
  function read() {
    const value = new URLSearchParams(location.hash.slice(1)).get("range");
    return Object.hasOwn(presets, value) ? value : "24h";
  }
  function sync() {
    range = read();
    for (const link of links) {
      if (link.pathname !== "/inbox") link.hash = "range=" + range;
      if (link.pathname === location.pathname)
        link.setAttribute("aria-current", "page");
    }
    for (const b of picker.children)
      b.setAttribute("aria-pressed", b.textContent === range);
  }
  function init(change) {
    for (const label of Object.keys(presets)) {
      const b = document.createElement("button");
      b.textContent = label;
      b.type = "button";
      b.onclick = () => {
        if (label === range) return;
        history.replaceState(null, "", "#range=" + label);
        sync();
        change();
      };
      picker.append(b);
    }
    window.addEventListener("hashchange", () => {
      sync();
      change();
    });
    sync();
  }
  function period(now) {
    const format = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    document.getElementById("period").textContent =
      format.format(now - presets[range][0] * 60000) +
      " – " +
      format.format(now) +
      " · Local time";
  }
  return {
    init,
    period,
    get label() {
      return range;
    },
    get minutes() {
      return presets[range][0];
    },
    get interval() {
      return presets[range][1];
    },
  };
})();
