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
  const pageSize = 10;
  function paginate(rows, page) {
    const index = Math.max(
      0,
      Math.min(page, Math.ceil(rows.length / pageSize) - 1),
    );
    const start = index * pageSize;
    return { index, start, items: rows.slice(start, start + pageSize) };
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
    function step(label, delta) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.setAttribute("aria-label", label + " page of " + name);
      button.onclick = () => {
        page += delta;
        change(column, direction);
      };
      return button;
    }
    let page = 0;
    const prev = step("Previous", -1),
      next = step("Next", 1);
    toolbar.append(input, reset, prev, status, next);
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
        page === 0 &&
        !input.value &&
        column === initial &&
        (column === null || direction === -1);
    }
    function setSort(index, order) {
      page = 0;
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
      page = 0;
      sync();
      change(column, direction);
    };
    reset.onclick = clear;
    sync();
    return {
      clear,
      setSort,
      firstPage() {
        page = 0;
      },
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
      rows(records, onFiltered) {
        const result = select(records, input.value, column, direction);
        onFiltered?.(result);
        const { index, start, items } = paginate(result, page);
        page = index;
        prev.hidden = next.hidden = result.length <= pageSize;
        prev.disabled = page === 0;
        next.disabled = start + items.length >= result.length;
        const count =
          (prev.hidden
            ? ""
            : start + 1 + "–" + (start + items.length) + " of ") +
          result.length +
          (input.value ? " / " + records.length : "");
        if (status.textContent !== count) status.textContent = count;
        sync();
        return items;
      },
    };
  }
  // Keep controls and headers mounted across polling. Build DOM rows only
  // for the visible page, after searching and sorting the entire dataset.
  function grid(name, record, cell) {
    const make = (tag, cls) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      return node;
    };
    const box = make("section"),
      bar = make("div", "table-heading"),
      heading = make("h2"),
      toolbar = make("div"),
      scroll = make("div", "table-wrap"),
      table = make("table"),
      head = make("thead"),
      body = make("tbody"),
      empty = make("small");
    heading.textContent = name;
    dashboardHelp.heading(heading, name);
    table.setAttribute("aria-label", name);
    bar.append(heading, toolbar);
    table.append(head, body);
    scroll.append(table);
    box.append(bar, scroll, empty);
    let current = { keys: [], records: [] };
    const controls = create(name, toolbar, () => draw(current));
    function draw({ keys, records }) {
      const rows = controls.rows(records);
      body.replaceChildren(
        ...rows.map(({ item }) => {
          const tr = make("tr");
          for (const key of keys) tr.append(cell(item, key, item[key]));
          return tr;
        }),
      );
      empty.hidden = rows.length > 0;
      empty.textContent = records.length
        ? "No matching rows."
        : "Nothing here right now.";
      table.hidden = !records.length;
    }
    return {
      box,
      firstPage: controls.firstPage,
      update(rows) {
        // A failed first update may have different columns from the first
        // usable rows. Save them only after the whole grid renders.
        const first = rows.length && !current.keys.length;
        const keys = first ? Object.keys(rows[0]) : current.keys;
        const next = { keys, records: rows.map((row) => record(row, keys)) };
        let header;
        if (first) {
          header = make("tr");
          for (const key of keys) {
            const th = make("th");
            th.textContent = key
              .replace(/([a-z])([A-Z])/g, "$1 $2")
              .replace(/^pr(s?)$/, "PR$1")
              .replace(/^github$/, "GitHub");
            header.append(th);
          }
          controls.headers(header.cells);
        }
        draw(next);
        if (header) head.replaceChildren(header);
        current = next;
      },
    };
  }
  return { select, create, grid, paginate };
})();
