// Keys retain numeric and timestamp values. Search also covers the labels
// displayed by the page, including linked issue numbers and job titles.
const tableTools = (() => {
  const collator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: "base",
  });
  function select(records, query, column, direction) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = records.filter((record) => {
      if (!words.length) return true;
      const text = (
        record.values.join(" ") +
        " " +
        (record.search || "")
      ).toLowerCase();
      return words.every((word) => text.includes(word));
    });
    if (column != null)
      rows.sort((a, b) => {
        const x = a.values[column],
          y = b.values[column];
        if (x == null || y == null)
          return Number(x == null) - Number(y == null);
        return (
          direction *
          (typeof x === "number" && typeof y === "number"
            ? x - y
            : collator.compare(x, y))
        );
      });
    return rows;
  }
  function create(name, toolbar, change, initial = null) {
    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = "Filter rows";
    input.setAttribute("aria-label", "Filter " + name);
    const status = document.createElement("span");
    status.setAttribute("aria-live", "polite");
    const reset = document.createElement("button");
    reset.type = "button";
    reset.textContent = "Reset";
    reset.setAttribute("aria-label", "Reset " + name);
    toolbar.classList.add("table-tools");
    toolbar.append(input, status, reset);
    let headers = [],
      column = initial,
      direction = initial === null ? 1 : -1;
    function sync() {
      headers.forEach((th, i) => {
        if (column === i)
          th.setAttribute(
            "aria-sort",
            direction === 1 ? "ascending" : "descending",
          );
        else th.removeAttribute("aria-sort");
      });
      reset.disabled =
        !input.value &&
        column === initial &&
        (column === null || direction === -1);
    }
    function setSort(index, order) {
      column = index;
      direction = order;
      sync();
      change(column, direction);
    }
    function clear() {
      input.value = "";
      setSort(initial, initial === null ? 1 : -1);
    }
    input.oninput = () => {
      sync();
      change(column, direction);
    };
    reset.onclick = clear;
    sync();
    return {
      clear,
      setSort,
      headers(cells) {
        headers = Array.from(cells);
        headers.forEach((th, i) => {
          th.scope = "col";
          const button = document.createElement("button");
          button.type = "button";
          button.className = "sort-column";
          button.textContent = th.textContent;
          button.setAttribute(
            "aria-label",
            "Sort " + name + " by " + th.textContent,
          );
          button.onclick = () => setSort(i, column === i ? -direction : 1);
          th.replaceChildren(button);
        });
        sync();
      },
      rows(records) {
        const result = select(records, input.value, column, direction);
        const count = input.value
          ? result.length + " / " + records.length
          : String(records.length);
        if (status.textContent !== count) status.textContent = count;
        return result;
      },
    };
  }
  return { select, create };
})();
