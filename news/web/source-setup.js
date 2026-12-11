export function createSourceEditor(root, { request, getSnapshot = () => null }) {
  const $ = (selector) => root.querySelector(selector);
  const dialog = $("#source-dialog");
  const fields = ["items", "title", "link", "description", "date", "image"];
  const timers = root.defaultView || globalThis;
  let source,
    save,
    remove,
    generation = 0,
    debounce,
    pollTimer,
    pendingId = null,
    lastAction = "detect",
    ready = false,
    disposed = false;

  function config() {
    const kind = $("#source-kind").value;
    return {
      id: source.id,
      url: $("#source-url").value.trim(),
      prompt: $("#source-prompt").value.trim(),
      kind,
      label: $("#source-label").value.trim(),
      topic: source.topic || "",
      ...(kind === "listing"
        ? {
            selectors: Object.fromEntries(
              fields.map((key) => [key, $("#xpath-" + key).value.trim()]),
            ),
          }
        : {}),
    };
  }
  function fill(value) {
    source = structuredClone(value);
    for (const key of ["url", "prompt", "label"])
      $("#source-" + key).value = value[key] || "";
    $("#source-kind").value = value.kind === "page" ? "auto" : value.kind || "auto";
    for (const key of fields) $("#xpath-" + key).value = value.selectors?.[key] || "";
    $("#source-xpaths").hidden = value.kind !== "listing";
    $("#source-url").scrollLeft = 0;
  }
  function status(message, loading = false) {
    $("#source-status").textContent = message;
    $("#source-preview").setAttribute("aria-busy", String(loading));
    $("#source-preview-loading").hidden = !loading;
    $("#source-use").disabled = !ready || loading;
    $("#source-retry").hidden = true;
  }
  function lock(value) {
    for (const element of dialog.querySelectorAll(
      "input,select,textarea,#source-detect",
    ))
      element.disabled = value;
    $("#source-stop").hidden = !value || !pendingId;
  }
  function show(result, token) {
    if (disposed || token !== generation || !dialog.open) return;
    if (result.status === "running") {
      pendingId = result.id;
      lock(true);
      status("Finding items…", true);
      timers.clearTimeout(pollTimer);
      pollTimer = timers.setTimeout(async () => {
        try {
          const snapshot = await request("status");
          if (snapshot.sourceSetup?.id === pendingId) show(snapshot.sourceSetup, token);
          else if (token === generation)
            failure("Detection status is unavailable. Stop detection before retrying.");
        } catch {
          if (token === generation)
            failure("Could not check detection. Retry, or stop detection.");
        }
      }, 2000);
      return;
    }
    pendingId = null;
    lock(false);
    fill(result.source);
    const list = $("#source-preview-items");
    list.replaceChildren();
    for (const item of result.items || []) {
      const li = root.createElement("li");
      const link = root.createElement("a");
      link.textContent = item.title;
      try {
        const url = new URL(item.url);
        if (url.protocol === "https:") {
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
      } catch {}
      li.append(link);
      const address = root.createElement("small");
      address.textContent = item.url;
      li.append(address);
      if (item.excerpt) {
        const p = root.createElement("p");
        p.textContent = item.excerpt.slice(0, 240);
        li.append(p);
      }
      list.append(li);
    }
    ready =
      result.status !== "error" &&
      result.status !== "stopped" &&
      (result.items?.length || 0) > 0;
    status(
      result.message ||
        (ready
          ? (result.source.kind === "feed" ? "RSS / Atom feed" : "Web listing") +
            " · " +
            result.total +
            " items"
          : "No items found. Adjust the settings."),
    );
    $("#source-retry").hidden = ready;
  }
  function failure(message) {
    ready = false;
    status(message);
    $("#source-retry").hidden = false;
    if (!pendingId) lock(false);
  }
  async function run(detect) {
    if (disposed || pendingId) return;
    timers.clearTimeout(debounce);
    const token = ++generation;
    ready = false;
    lastAction = detect ? "detect" : "preview";
    const value = config();
    if (
      (value.url && !$("#source-url").checkValidity()) ||
      (!value.url && (!detect || !value.prompt))
    ) {
      failure(
        detect
          ? "Describe the source or add a public HTTPS URL."
          : "Add a public HTTPS URL to preview these settings.",
      );
      return;
    }
    if (
      !detect &&
      value.kind === "listing" &&
      ["items", "title", "link"].some((key) => !value.selectors[key])
    ) {
      failure("Items, title and link XPath rules are required.");
      return;
    }
    if (detect) {
      value.kind = "auto";
      delete value.selectors;
    }
    status(detect ? "Finding items…" : "Updating preview…", true);
    $("#source-preview-items").replaceChildren();
    if (detect) pendingId = crypto.randomUUID();
    lock(true);
    try {
      const result = await request(
        detect ? "source-detect" : "source-preview",
        detect ? { source: value, id: pendingId } : { source: value },
      );
      if (token !== generation || disposed || !dialog.open) return;
      show(detect ? result.sourceSetup : { ...result, status: "ready" }, token);
    } catch (error) {
      if (token === generation && ["BUSY", "TOO_LARGE"].includes(error.code)) {
        pendingId = null;
        lock(false);
        failure(
          error.code === "TOO_LARGE"
            ? "The source exceeds News’s download limits. Try a feed or a smaller listing page."
            : "Another collection or approved agent run is active. Finish or stop it before detecting again; you can still edit the parameters.",
        );
        return;
      }
      if (token === generation)
        failure(
          "Could not load this source. Check the URL or XPath rules, then retry. Only public, server-rendered HTTPS pages and feeds are supported.",
        );
    }
  }
  async function stop() {
    if (!pendingId) return true;
    try {
      const result = await request("source-stop", { id: pendingId });
      if (
        result.run?.canStop &&
        result.sourceSetup?.id === pendingId &&
        result.sourceSetup.status === "running"
      )
        throw Error();
      pendingId = null;
      lock(false);
      ready = false;
      status("Stopped.");
      return true;
    } catch {
      failure(
        "Stopping was not confirmed. Retry Stop detection or resolve the owned run in Holi.",
      );
      return false;
    }
  }
  async function close() {
    timers.clearTimeout(debounce);
    timers.clearTimeout(pollTimer);
    if (!(await stop())) return;
    timers.clearTimeout(pollTimer);
    generation++;
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }
  $("#source-detect").addEventListener("click", () => run(true));
  $("#source-prompt").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void run(true);
  });
  $("#source-retry").addEventListener("click", () =>
    pendingId
      ? show({ status: "running", id: pendingId }, generation)
      : run(lastAction === "detect"),
  );
  $("#source-stop").addEventListener("click", stop);
  $("#source-close").addEventListener("click", close);
  $("#source-remove").addEventListener("click", async () => {
    const control = $("#source-remove");
    if (!remove || control.disabled) return;
    control.disabled = true;
    const onRemove = remove;
    await close();
    if (!dialog.open) onRemove();
    else control.disabled = false;
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void close();
  });
  for (const element of dialog.querySelectorAll("input,textarea,select"))
    element.addEventListener("input", () => {
      ready = false;
      generation++;
      timers.clearTimeout(debounce);
      $("#source-preview-items").replaceChildren();
      $("#source-xpaths").hidden = $("#source-kind").value !== "listing";
      if (element.id === "source-prompt") {
        status("Detect again to apply changes.");
        return;
      }
      status("Updating preview…");
      if (config().kind !== "auto") debounce = timers.setTimeout(() => run(false), 700);
    });
  $("#source-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!ready || pendingId) return;
    const value = config();
    if (!value.label) {
      failure("Give this source a label in Type & parameters.");
      $("#source-parameters").open = true;
      return;
    }
    save(value);
    void close();
  });
  return {
    open(value, onSave, onRemove = null) {
      if (dialog.open) return;
      generation++;
      ready = false;
      pendingId = null;
      save = onSave;
      remove = onRemove;
      $("#source-remove").hidden = !onRemove;
      $("#source-remove").disabled = false;
      fill(
        value || {
          id: crypto.randomUUID(),
          url: "",
          kind: "auto",
          label: "",
          topic: "",
          prompt: "",
        },
      );
      $("#source-preview-items").replaceChildren();
      $("#source-parameters").open = Boolean(value);
      lock(false);
      status("Enter a source to preview.");
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      $("#source-prompt").focus();
      const active = getSnapshot()?.sourceSetup;
      if (active?.status === "running") {
        fill(active.source);
        show(active, generation);
      } else if (value) void run(value.kind === "auto" || value.kind === "page");
    },
    destroy() {
      disposed = true;
      generation++;
      timers.clearTimeout(debounce);
      timers.clearTimeout(pollTimer);
    },
  };
}
