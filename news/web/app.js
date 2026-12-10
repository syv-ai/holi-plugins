import { createSourceEditor } from "./source-setup.js";

const $ = (selector, root = document) => root.querySelector(selector);
const API = "/api/";

export function mount(root = document, options = {}) {
  const request = options.fetch || globalThis.fetch.bind(globalThis);
  const state = {
    snapshot: null,
    connected: false,
    busy: false,
    preparing: false,
    stopping: false,
    draftRevision: null,
    draft: null,
    conflict: false,
    timer: null,
    stopped: false,
  };
  const edition = $("#edition", root);
  const dialog = $("#settings-dialog", root);
  const notices = $("#notices", root);
  const reader = $("#reader", root);
  let readerGeneration = 0;
  let readerFocus = null;
  let editionSignature = null;
  const sourceEditor = createSourceEditor(root, {
    getSnapshot: () => state.snapshot,
    request: async (operation, body = {}) => {
      const result = await call(operation, body);
      render();
      return result;
    },
  });

  function text(tag, value, className) {
    const node = root.createElement(tag);
    if (className) node.className = className;
    node.textContent = value == null ? "" : String(value);
    return node;
  }

  function notice(message, error = false) {
    notices.replaceChildren();
    if (message) {
      const node = text("p", message, error ? "notice error" : "notice");
      notices.append(node);
    }
  }

  async function call(op, body = {}) {
    const response = await request(`${API}${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-News": "1" },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    if (!result?.ok) {
      const error = new Error(
        result?.message || `News service unavailable (${response.status})`,
      );
      error.code = result?.code || "UNAVAILABLE";
      throw error;
    }
    if (!["article", "source-preview"].includes(op)) state.snapshot = result.value;
    state.connected = true;
    return result.value;
  }

  function button(label, action, className = "") {
    const element = text("button", label, className);
    element.type = "button";
    element.addEventListener("click", action);
    return element;
  }

  function articleLink(story, label) {
    const link = root.createElement("a");
    if (label) link.textContent = label;
    const safe = safeArticleUrl(story.url);
    if (safe) {
      link.href = safe;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.addEventListener("click", (event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        openReader(story);
      });
    } else link.setAttribute("aria-disabled", "true");
    return link;
  }

  function thumbnail(story, art) {
    const shimmer = text("span", "", "image-shimmer");
    shimmer.setAttribute("aria-hidden", "true");
    art.setAttribute("aria-busy", "true");
    art.append(shimmer);
    let failed = false;
    const image = root.createElement("img");
    const fail = () => {
      if (failed) return;
      failed = true;
      image.remove();
      shimmer.remove();
      art.classList.remove("has-image");
      art.setAttribute("aria-busy", "false");
      art.append(text("span", "No image available", "image-empty"));
    };
    image.alt = "";
    image.className = "article-image";
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("load", async () => {
      try {
        if (typeof image.decode === "function") await image.decode();
      } catch {
        fail();
        return;
      }
      if (failed) return;
      shimmer.remove();
      art.classList.add("has-image");
      art.setAttribute("aria-busy", "false");
    });
    image.addEventListener("error", fail);
    image.src = "/media/" + encodeURIComponent(story.id);
    art.append(image);
  }

  async function openReader(story) {
    const generation = ++readerGeneration;
    if (reader.hidden) readerFocus = root.activeElement;
    reader.hidden = false;
    edition.hidden = true;
    notices.hidden = true;
    reader.replaceChildren();
    const navigation = root.createElement("nav");
    navigation.className = "reader-navigation";
    const original = text("a", "Open original", "original-link");
    const safe = safeArticleUrl(story.url);
    if (safe) {
      original.href = safe;
      original.target = "_blank";
      original.rel = "noopener noreferrer";
    }
    navigation.append(button("Back to edition", closeReader, "secondary"), original);
    const heading = text("h1", story.title);
    const attribution = text(
      "p",
      story.source + " · " + formatStoryDate(story),
      "reader-meta",
    );
    const hero = root.createElement("div");
    hero.className = "reader-image";
    thumbnail(story, hero);

    const content = root.createElement("article");
    content.className = "reader-content";
    content.setAttribute("aria-busy", "true");
    const loading = text("p", "Loading article…", "reader-status");
    loading.setAttribute("role", "status");
    const skeleton = text("span", "", "skeleton");
    skeleton.setAttribute("aria-hidden", "true");
    content.append(loading, skeleton);
    reader.append(navigation, heading, attribution, hero, content);
    reader.focus();
    try {
      const article = await call("article", { articleId: story.id });
      if (generation !== readerGeneration || state.stopped) return;
      content.replaceChildren();
      if (article.byline) attribution.textContent += " · " + article.byline;
      if (!article.available) {
        content.append(
          text(
            "p",
            article.restricted
              ? "This article requires publisher access. Open the original to read it."
              : "This publisher’s article could not be extracted. Open the original to continue.",
            "reader-status",
          ),
        );
        if (story.excerpt) content.append(text("p", story.excerpt));
      } else {
        for (const block of article.blocks || []) {
          const tag =
            { heading: "h2", quote: "blockquote", code: "pre" }[block.type] || "p";
          content.append(
            text(tag, block.text, block.type === "list-item" ? "reader-list-item" : ""),
          );
        }
      }
    } catch {
      if (generation !== readerGeneration || state.stopped) return;
      content.replaceChildren(
        text(
          "p",
          "Could not load this article. Retry, or open the original.",
          "reader-status",
        ),
        button("Retry", () => openReader(story), "secondary"),
      );
    } finally {
      if (generation === readerGeneration) content.removeAttribute("aria-busy");
    }
  }

  function closeReader() {
    if (reader.hidden) return;
    readerGeneration++;
    reader.hidden = true;
    reader.replaceChildren();
    edition.hidden = false;
    notices.hidden = false;
    if (readerFocus?.isConnected) readerFocus.focus();
    else $("#settings", root).focus();
  }

  function storyCard(story, lead = false) {
    const card = root.createElement("article");
    card.className = `story${lead ? " lead" : ""}`;
    const art = articleLink(story);
    art.className = "art";
    art.setAttribute("aria-label", "Read " + story.title);
    if (safeArticleUrl(story.url)) thumbnail(story, art);

    card.append(art);
    const meta = root.createElement("div");
    meta.className = "story-meta";
    const topic = text("span", story.topic, "topic");
    const source = text("span", story.source);
    const date = text("time", formatStoryDate(story));
    if (story.publishedAt) date.dateTime = story.publishedAt;
    meta.append(topic, source, date);
    card.append(meta);
    const heading = root.createElement(lead ? "h2" : "h2");
    const link = articleLink(story, story.title);
    link.className = "story-link";
    heading.append(link);
    card.append(heading);
    if (story.excerpt) card.append(text("p", story.excerpt));
    const actions = root.createElement("div");
    actions.className = "story-actions";
    const dismiss = button("Not interested", () => feedback(story, "not-interested"));
    dismiss.disabled = state.busy;
    actions.append(dismiss);
    const hasTopic =
      Boolean(story.topic) &&
      state.snapshot.preferences.value.sources.some(
        (source) => source.topic === story.topic,
      );
    const less = button("Too much of this", () => feedback(story, "less-topic"));
    less.disabled = !hasTopic || state.busy;
    less.title = hasTopic
      ? "Limit this topic to one story per edition."
      : "No source is assigned to this topic.";
    actions.append(less);
    const original = text("a", "Open original", "original-link");
    if (safeArticleUrl(story.url)) {
      original.href = safeArticleUrl(story.url);
      original.target = "_blank";
      original.rel = "noopener noreferrer";
    }
    actions.append(original);
    card.append(actions);
    return card;
  }

  function formatStoryDate(story) {
    return story.publishedAt
      ? formatDate(story.publishedAt)
      : story.discoveredAt
        ? "First seen " + formatDate(story.discoveredAt)
        : "Date unavailable";
  }

  function formatDate(value) {
    if (!value) return "Date unavailable";
    const date = new Date(value);
    return Number.isNaN(date.valueOf())
      ? "Date unavailable"
      : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
  }

  function safeArticleUrl(value) {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  function render() {
    const snapshot = state.snapshot;
    $("#connection", root).textContent = state.connected ? "Connected" : "Disconnected";
    $("#connection", root).classList.toggle("connection-lost", !state.connected);
    $("#refresh", root).disabled = state.busy || state.preparing || state.stopping;
    $("#stop", root).hidden = !snapshot?.run?.canStop;
    $("#stop", root).disabled = state.stopping || !snapshot?.run?.canStop;
    $("#settings", root).disabled = state.busy;
    $("#loading", root).hidden =
      Boolean(snapshot?.edition) || !(state.busy || state.preparing);
    const { sourceSetup, ...editionSnapshot } = snapshot || {};
    const signature = JSON.stringify([editionSnapshot, state.busy, state.preparing]);
    if (signature === editionSignature) return;
    editionSignature = signature;
    edition.replaceChildren();
    if (!snapshot) {
      edition.append(status("Connecting to your local News service.", "loading"));
      return;
    }
    const warnings = [...(snapshot.warnings || [])];
    if (snapshot.preferenceError)
      warnings.unshift(
        "Preferences could not be read. The existing edition remains available. Fix the preferences file, then reload saved preferences in Settings.",
      );
    for (const warning of warnings) edition.append(text("p", warning, "warning"));
    if (snapshot.run?.error)
      edition.append(
        text(
          "p",
          `${snapshot.run.error} Retry Stop to cancel the owned run. If it still fails, reconnect to the service and try Stop again.`,
          "warning",
        ),
      );
    if (!snapshot.agentAvailable)
      edition.append(
        text(
          "p",
          "Your agent is unavailable. Approve or reopen News in Settings to enable curation.",
          "warning",
        ),
      );
    if (snapshot.run?.state === "running" || state.busy || state.preparing)
      edition.append(
        text(
          "p",
          snapshot.run?.state === "running"
            ? "Your edition is being refreshed."
            : "Updating your edition…",
          "warning",
        ),
      );
    if (!snapshot.edition) {
      edition.append(
        status(
          "Your edition is ready when you are.",
          "No stories yet. Add an RSS feed, blog, or website to begin.",
          true,
        ),
      );
      return;
    }
    const editionData = snapshot.edition;
    const wrap = root.createElement("div");
    wrap.className = "edition";
    const head = root.createElement("header");
    head.className = "edition-head";
    const title = root.createElement("div");
    title.append(
      text(
        "p",
        editionData.day === today()
          ? "YOUR DAILY EDITION"
          : `EDITION · ${editionData.day}`,
        "kicker",
      ),
    );
    title.append(
      text(
        "h1",
        editionData.day === today()
          ? "A few things worth your time."
          : "Your previous edition.",
      ),
    );
    title.append(
      text(
        "p",
        editionData.day === today()
          ? "A finite selection from sources you chose."
          : "This edition is from an earlier day. Refresh for today.",
      ),
    );
    head.append(
      title,
      text(
        "span",
        `${editionData.stories.length} ${editionData.stories.length === 1 ? "story" : "stories"}`,
        "count",
      ),
    );
    wrap.append(head);
    const stories = editionData.stories.filter(
      (story) => !snapshot.feedback.dismissedArticleIds.includes(story.id),
    );
    if (!stories.length) {
      wrap.append(
        status(
          "That’s the edition.",
          "No stories remain after your feedback.",
          false,
          true,
        ),
      );
    } else {
      const layout = root.createElement("div");
      layout.className = "lead-layout";
      layout.append(storyCard(stories[0], true));
      const supporting = root.createElement("div");
      supporting.className = "supporting";
      stories.slice(1, 3).forEach((story) => supporting.append(storyCard(story)));
      layout.append(supporting);
      wrap.append(layout);
      if (stories.length > 3) {
        const rest = root.createElement("div");
        rest.className = "rest";
        stories.slice(3).forEach((story) => rest.append(storyCard(story)));
        wrap.append(rest);
      }
    }
    const end = root.createElement("footer");
    end.className = "edition-end";
    end.append(
      text(
        "span",
        `You’re all caught up. ${stories.length} ${stories.length === 1 ? "story" : "stories"} in this edition.`,
      ),
    );
    end.append(button("Reset dismissed stories", resetDismissed, "quiet"));
    wrap.append(end);
    edition.append(wrap);
  }

  function today() {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }
  function status(title, description, add = false, centered = false) {
    const section = root.createElement("section");
    section.className = "status-card";
    if (centered) section.classList.add("edition-end-state");
    section.append(text("h1", title), text("p", description));
    if (add) section.append(button("Add your first source", openSettings, "primary"));
    return section;
  }

  async function mutate(op, body) {
    if (state.busy) return;
    state.busy = true;
    notice("");
    render();
    try {
      await call(op, body);
      notice("Your edition is up to date.");
      return true;
    } catch (error) {
      handleError(error);
      return false;
    } finally {
      state.busy = false;
      render();
    }
  }

  async function feedback(story, action) {
    if (!state.snapshot || state.busy) return;
    const okay = await mutate("feedback", {
      revision: state.snapshot.preferences.revision,
      articleId: story.id,
      action,
    });
    if (okay)
      notice(
        action === "not-interested"
          ? "Story dismissed."
          : "This topic is limited to one story per edition.",
      );
  }

  async function resetDismissed() {
    await mutate("feedback", {
      revision: state.snapshot.preferences.revision,
      action: "reset-dismissed",
    });
  }

  async function refresh() {
    if (state.preparing || state.stopping || state.busy) return;
    state.preparing = true;
    notice("");
    render();
    try {
      await call("prepare", {});
      notice("Your edition is up to date.");
    } catch (error) {
      handleError(error);
    } finally {
      state.preparing = false;
      render();
    }
  }

  async function stop() {
    if (state.stopping) return;
    state.stopping = true;
    render();
    try {
      await call("stop", {});
      notice("Run stopped.");
    } catch (error) {
      handleError(error);
      notice("Could not stop the run. Retry Stop when the service is available.", true);
    } finally {
      state.stopping = false;
      render();
    }
  }

  function handleError(error) {
    state.connected = error.code !== "UNAVAILABLE";
    if (error.code === "CONFLICT") {
      state.conflict = true;
      $("#reload-preferences", root).hidden = false;
      $("#draft-error", root).textContent =
        "Preferences changed elsewhere. Your draft is preserved; reload saved preferences before saving again.";
      $("#draft-error", root).hidden = false;
    } else notice(error.message || "The operation failed. Try again.", true);
    render();
  }

  function openSettings() {
    state.draft = structuredClone(state.snapshot.preferences.value);
    state.draftRevision = state.snapshot.preferences.revision;
    state.conflict = false;
    $("#reload-preferences", root).hidden = false;
    $("#draft-error", root).hidden = true;
    renderSettings();
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    $("#sources", root).querySelector("input")?.focus();
  }

  function renderSettings() {
    if (!state.draft) return;
    const sources = $("#sources", root);
    sources.replaceChildren();
    state.draft.sources.forEach((source, index) => {
      const row = root.createElement("section");
      row.className = "source-row";
      const values = [
        ["Label", "label", "text"],
        ["Website or feed URL", "url", "url"],
        ["Topic", "topic", "text"],
      ];
      for (const [label, key, type] of values) {
        const field = root.createElement("label");
        field.textContent = label;
        const input = root.createElement("input");
        input.type = type;
        input.required = key !== "topic";
        input.maxLength = { label: 100, url: 2048, topic: 60 }[key];
        input.value = source[key] || "";
        input.addEventListener("input", () => {
          source[key] = input.value;
        });
        field.append(input);
        row.append(field);
      }
      const kindLabel = root.createElement("label");
      kindLabel.textContent = "Source type";
      const kind = root.createElement("select");
      for (const value of ["auto", "feed", "page", "listing"])
        kind.append(option(value, value));
      kind.value = source.kind;
      kind.addEventListener("change", () => {
        const candidate = { ...source, kind: kind.value };
        if (candidate.kind !== "listing") delete candidate.selectors;
        else
          candidate.selectors ||= {
            items: "//article",
            title: ".//h2",
            link: ".//a/@href",
          };
        kind.value = source.kind;
        sourceEditor.open(candidate, (updated) => {
          state.draft.sources[index] = updated;
          renderSettings();
        });
      });
      kindLabel.append(kind);
      row.append(kindLabel);
      row.append(
        button(
          "Configure & preview",
          () =>
            sourceEditor.open(source, (updated) => {
              state.draft.sources[index] = updated;
              renderSettings();
            }),
          "secondary",
        ),
      );
      row.append(
        button(
          "Remove source",
          () => {
            state.draft.sources.splice(index, 1);
            renderSettings();
          },
          "remove-source",
        ),
      );
      sources.append(row);
    });
    $("#edition-size", root).value = state.draft.editionSize;
    const topics = $("#topics", root);
    topics.replaceChildren();
    const names = new Set([
      ...Object.keys(state.draft.topics || {}),
      ...state.draft.sources.map((source) => source.topic).filter(Boolean),
    ]);
    for (const topic of names) {
      const row = root.createElement("label");
      row.className = "topic-row";
      row.append(text("span", topic));
      const select = root.createElement("select");
      for (const value of ["normal", "less", "hide"])
        select.append(option(value, value));
      select.value = state.draft.topics[topic] || "normal";
      select.addEventListener("change", () => {
        state.draft.topics[topic] = select.value;
      });
      row.append(select);
      topics.append(row);
    }
  }

  function option(label, value) {
    const result = text("option", label);
    result.value = value;
    return result;
  }

  function validateDraft() {
    const draft = state.draft;
    const size = Number($("#edition-size", root).value);
    if (!Number.isInteger(size) || size < 1 || size > 12)
      return "Choose an edition size from 1 to 12.";
    if (draft.sources.length > 20) return "You can add at most 20 sources.";
    if (
      draft.sources.some((source) => !source.label.trim() || source.label.length > 100)
    )
      return "Each source needs a label of at most 100 characters.";
    if (
      draft.sources.some(
        (source) =>
          source.topic !== "" &&
          !/^(?!__proto__$|constructor$|prototype$)[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(
            source.topic,
          ),
      )
    )
      return "Topics are optional: use up to 60 letters, numbers, spaces, underscores, dots or hyphens, starting with a letter or number; reserved names are not allowed.";
    for (const source of draft.sources) {
      try {
        const url = new URL(source.url);
        if (
          source.url.length > 2048 ||
          url.href.length > 2048 ||
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          !url.hostname ||
          url.hostname.endsWith(".")
        )
          throw new Error();
      } catch {
        return "Each source needs a public HTTPS URL of at most 2048 characters, without credentials or a non-default port.";
      }
    }
    if (new Set(draft.sources.map((source) => source.id)).size !== draft.sources.length)
      return "Each source must have a unique ID.";
    draft.editionSize = size;
    return null;
  }

  async function savePreferences(event) {
    event.preventDefault();
    const error = validateDraft();
    $("#draft-error", root).textContent = error || "";
    $("#draft-error", root).hidden = !error;
    if (error || state.busy) return;
    state.busy = true;
    render();
    try {
      await call("preferences", {
        revision: state.draftRevision,
        preferences: state.draft,
      });
      state.draft = null;
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      notice("Preferences saved.");
    } catch (failure) {
      handleError(failure);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function load() {
    try {
      await call("status", {});
      render();
    } catch (error) {
      state.connected = false;
      render();
      notice("News is disconnected. Reconnect to restore your edition.", true);
    }
  }

  async function poll() {
    if (root.visibilityState === "visible" && !state.stopped) {
      try {
        await call("status", {});
        render();
      } catch {
        state.connected = false;
        render();
      }
    }
  }

  function reconnect() {
    if (state.connected) return;
    load();
  }
  $(".wordmark", root).addEventListener("click", closeReader);
  $("#refresh", root).addEventListener("click", refresh);
  $("#stop", root).addEventListener("click", stop);
  $("#settings", root).addEventListener("click", openSettings);
  const closeDialog = () => {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  };
  $("#close-settings", root).addEventListener("click", closeDialog);
  $("#cancel-settings", root).addEventListener("click", closeDialog);
  $("#add-source", root).addEventListener("click", () => {
    if (!state.draft || state.draft.sources.length >= 20) return;
    sourceEditor.open(null, (source) => {
      state.draft.sources.push(source);
      renderSettings();
    });
  });
  $("#preferences-form", root).addEventListener("submit", savePreferences);
  $("#edition-size", root).addEventListener("input", (event) => {
    if (state.draft) state.draft.editionSize = Number(event.target.value);
  });
  $("#reload-preferences", root).addEventListener("click", async () => {
    try {
      await call("status", {});
      state.draft = structuredClone(state.snapshot.preferences.value);
      state.draftRevision = state.snapshot.preferences.revision;
      state.conflict = false;
      $("#draft-error", root).hidden = true;
      renderSettings();
    } catch (error) {
      handleError(error);
    }
  });
  root.addEventListener("visibilitychange", poll);
  root.defaultView?.addEventListener("online", reconnect);
  root.defaultView?.addEventListener("focus", reconnect);
  const timers = root.defaultView || globalThis;
  state.timer = timers.setInterval(poll, 12000);
  load();
  return {
    refresh,
    stop,
    openSettings,
    destroy() {
      state.stopped = true;
      readerGeneration++;
      sourceEditor.destroy();
      timers.clearInterval(state.timer);
      root.removeEventListener("visibilitychange", poll);
      root.defaultView?.removeEventListener("online", reconnect);
      root.defaultView?.removeEventListener("focus", reconnect);
    },
  };
}

if (typeof document !== "undefined" && document.querySelector("#edition"))
  mount(document);
