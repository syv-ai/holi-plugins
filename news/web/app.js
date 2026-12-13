import { createSourceEditor } from "./source-setup.js";
import { createIcon } from "./icons.js";

const $ = (selector, root = document) => root.querySelector(selector);
const API = "/api/";

export function mount(root = document, options = {}) {
  const request = options.fetch || globalThis.fetch.bind(globalThis);
  const state = {
    snapshot: null,
    connected: false,
    editionFailed: false,
    busy: false,
    preparing: false,
    stopping: false,
    draftRevision: null,
    draft: null,
    timer: null,
    stopped: false,
  };
  const edition = $("#edition", root);
  const area = $(".page", root) || edition;
  const dialog = $("#settings-dialog", root);
  const notices = $("#notices", root);
  let editionSignature = null;
  let refreshGeneration = 0;
  let snapshotRequest = 0;
  let snapshotFloor = 0;
  let appliedSnapshot = 0;
  const view = root.defaultView || globalThis;
  const Observer = view.IntersectionObserver;
  let areaVisible = !Observer;
  let activeVisit = null;
  let exposureScope = null;
  let exposureQueued = false;
  const visibleCards = new Set();
  const cardIds = new WeakMap();
  const visibilityThreshold = 0.01;
  const cardObserver = Observer
    ? new Observer(
        (entries) => {
          for (const entry of entries) {
            if (!edition.contains(entry.target)) continue;
            if (entry.isIntersecting && entry.intersectionRatio >= visibilityThreshold)
              visibleCards.add(entry.target);
            else visibleCards.delete(entry.target);
          }
          queueExposure();
        },
        { threshold: visibilityThreshold },
      )
    : null;
  const areaObserver = Observer
    ? new Observer(
        (entries) => {
          for (const entry of entries)
            if (entry.target === area)
              areaVisible =
                entry.isIntersecting && entry.intersectionRatio >= visibilityThreshold;
          activate();
        },
        { threshold: visibilityThreshold },
      )
    : null;

  function visible() {
    return !state.stopped && root.visibilityState === "visible" && areaVisible;
  }

  function activate() {
    if (!visible()) {
      activeVisit = null;
      exposureScope = null;
      return;
    }
    if (!activeVisit)
      activeVisit = {
        id: view.crypto.randomUUID(),
        acknowledged: false,
        pending: null,
      };
    acknowledgeVisit(activeVisit);
    queueExposure();
  }

  function acknowledgeVisit(visit) {
    if (visit.acknowledged) return Promise.resolve(true);
    if (visit.pending) return visit.pending;
    visit.pending = call("visit", { visitId: visit.id })
      .then((ack) => {
        visit.acknowledged = ack.visitId === visit.id;
        if (activeVisit === visit && visit.acknowledged) queueExposure();
        return visit.acknowledged;
      })
      .catch(() => false)
      .finally(() => {
        visit.pending = null;
      });
    return visit.pending;
  }

  function queueExposure() {
    if (exposureQueued || state.stopped) return;
    exposureQueued = true;
    queueMicrotask(() => {
      exposureQueued = false;
      exposeVisible();
    });
  }

  async function exposeVisible() {
    const visit = activeVisit;
    const key = state.snapshot?.edition?.key;
    if (!visible() || editionLoading() || !visit?.acknowledged || !key) return;
    if (exposureScope?.visit !== visit || exposureScope?.key !== key)
      exposureScope = { visit, key, sent: new Set(), pending: false };
    const scope = exposureScope;
    if (scope.pending) return;
    const ids = [
      ...new Set(
        [...visibleCards]
          .filter((card) => edition.contains(card))
          .map((card) => cardIds.get(card))
          .filter((id) => id && !scope.sent.has(id)),
      ),
    ].slice(0, 120);
    if (!ids.length) return;
    scope.pending = true;
    let succeeded = false;
    try {
      await call("exposure", { visitId: visit.id, editionKey: key, articleIds: ids });
      for (const id of ids) scope.sent.add(id);
      succeeded = true;
    } catch {
    } finally {
      scope.pending = false;
      if (succeeded && exposureScope === scope) queueExposure();
    }
  }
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
    if (message && error) {
      const node = text("p", message, "notice error");
      notices.append(node);
    }
  }

  async function call(op, body = {}) {
    const replacesSnapshot = !["source-preview", "visit", "exposure"].includes(op);
    const generation = refreshGeneration;
    const requestId = replacesSnapshot ? ++snapshotRequest : 0;
    if (replacesSnapshot && op !== "status") snapshotFloor = requestId;
    const fresh = () =>
      !state.stopped &&
      generation === refreshGeneration &&
      requestId >= snapshotFloor &&
      requestId >= appliedSnapshot;
    try {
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
      if (replacesSnapshot && fresh()) {
        appliedSnapshot = requestId;
        state.snapshot = result.value;
        state.editionFailed = false;
        state.connected = true;
      }
      return result.value;
    } catch (error) {
      error.obsolete = replacesSnapshot && !fresh();
      if (replacesSnapshot && !error.obsolete) appliedSnapshot = requestId;
      throw error;
    }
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
      link.target = "_self";
      link.rel = "noopener noreferrer";
    } else link.setAttribute("aria-disabled", "true");
    return link;
  }

  function thumbnail(story, art) {
    const shimmer = text("span", "", "image-shimmer");
    shimmer.setAttribute("aria-hidden", "true");
    art.setAttribute("aria-busy", "true");
    art.append(shimmer);
    const image = root.createElement("img");
    image.alt = "";
    image.className = "article-image";
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    let settled = false;
    const cover = () => {
      if (settled) return;
      settled = true;
      shimmer.remove();
      image.remove();
      art.classList.remove("has-image");
      art.setAttribute("aria-busy", "false");
      let hash = 2166136261;
      for (const char of `${story.id || ""}|${story.title || ""}|${story.source || ""}`)
        hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
      art.classList.add("editorial-cover", `cover-${hash % 6}`);
      const label = text(
        "span",
        (story.source || "News").toUpperCase(),
        "cover-source",
      );
      label.setAttribute("aria-hidden", "true");
      const title = text("span", story.title || "Untitled story", "cover-title");
      title.setAttribute("aria-hidden", "true");
      const mark = text(
        "span",
        String((story.title || "N").trim()[0] || "N").toUpperCase(),
        "cover-mark",
      );
      mark.setAttribute("aria-hidden", "true");
      art.append(mark, label, title);
    };
    image.addEventListener("load", async () => {
      try {
        if (typeof image.decode === "function") await image.decode();
      } catch {
        cover();
        return;
      }
      if (settled) return;
      settled = true;
      shimmer.remove();
      art.classList.add("has-image");
      art.setAttribute("aria-busy", "false");
    });
    image.addEventListener("error", cover);
    image.src = "/media/" + encodeURIComponent(story.id);
    art.append(image);
    if (image.complete && !image.naturalWidth) cover();
  }

  function storyCard(story, lead = false) {
    const card = root.createElement("article");
    card.className = `story${lead ? " lead" : ""}`;
    cardIds.set(card, story.id);
    const art = articleLink(story);
    art.className = "art";
    art.setAttribute("aria-label", "Read " + story.title);
    if (safeArticleUrl(story.url)) thumbnail(story, art);

    card.append(art);
    const meta = root.createElement("div");
    meta.className = "story-meta";
    const source = text("span", story.source);
    const date = text("time", formatStoryDate(story));
    if (story.publishedAt) date.dateTime = story.publishedAt;
    meta.append(source, date);
    card.append(meta);
    const heading = root.createElement(lead ? "h2" : "h2");
    const link = articleLink(story, story.title);
    link.className = "story-link";
    heading.append(link);
    card.append(heading);
    if (story.excerpt && !/^\s*comments[\s\p{P}]*$/iu.test(story.excerpt))
      card.append(text("p", story.excerpt));
    const actions = root.createElement("div");
    actions.className = "story-actions";
    const dismiss = button("", () => feedback(story, "not-interested"), "icon-button");
    dismiss.setAttribute("aria-label", "Not interested");
    dismiss.setAttribute("aria-description", "Not interested: hide this story.");
    dismiss.append(createIcon(root, "dismiss"));
    dismiss.disabled = state.busy;
    actions.append(dismiss);
    const less = button("", () => feedback(story, "less-like"), "icon-button");
    less.setAttribute("aria-label", "Too much of this");
    less.append(createIcon(root, "less"));
    less.disabled = state.busy;
    less.setAttribute(
      "aria-pressed",
      String(
        Boolean(state.snapshot.feedback.lessLike?.some((item) => item.id === story.id)),
      ),
    );
    less.setAttribute(
      "aria-description",
      "I like this, but show less similar content. Click again to undo.",
    );
    actions.append(less);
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

  function editionLoading() {
    return (
      state.preparing ||
      (!state.editionFailed &&
        state.connected &&
        state.snapshot?.editionPending === true)
    );
  }

  function editionPlaceholder() {
    const wrap = text("div", "", "edition edition-placeholder");
    const announcement = text("p", "Preparing your edition…", "edition-loading-status");
    announcement.setAttribute("role", "status");
    wrap.append(announcement);
    const layout = text("div", "", "lead-layout");
    const supporting = text("div", "", "supporting");
    const rest = text("div", "", "rest");
    layout.setAttribute("aria-hidden", "true");
    rest.setAttribute("aria-hidden", "true");
    const count = Math.min(
      12,
      Math.max(
        3,
        state.snapshot?.edition?.stories.length ||
          state.snapshot?.preferences.value.editionSize ||
          6,
      ),
    );
    for (let index = 0; index < count; index++) {
      const card = text("div", "", `story skeleton-card${index === 0 ? " lead" : ""}`);
      card.append(
        text("div", "", "art skeleton-block"),
        text("div", "", "story-meta skeleton-block"),
        text("h2", "", "skeleton-block"),
        text("p", "", "skeleton-block"),
      );
      if (index === 0) layout.append(card);
      else if (index < 3) supporting.append(card);
      else rest.append(card);
    }
    layout.append(supporting);
    wrap.append(layout, rest);
    return wrap;
  }

  function render() {
    if (state.stopped) return;
    const snapshot = state.snapshot;
    const generatedAt = snapshot?.edition?.generatedAt;
    const generatedTime = typeof generatedAt === "string" ? Date.parse(generatedAt) : NaN;
    const refreshing =
      state.preparing ||
      state.stopping ||
      ["starting", "running"].includes(snapshot?.run?.state);
    const updated = $("#last-updated", root);
    updated.hidden = refreshing || !Number.isFinite(generatedTime);
    if (!updated.hidden) updated.textContent = `Last updated ${relativeTime(generatedTime)}`;
    const loading = editionLoading();
    if (edition.getAttribute("aria-busy") !== String(loading))
      edition.setAttribute("aria-busy", String(loading));
    const refreshing =
      state.preparing ||
      state.stopping ||
      ["starting", "running"].includes(snapshot?.run?.state);
    const refreshControl = $("#refresh", root);
    if (refreshControl.getAttribute("aria-busy") !== String(refreshing))
      refreshControl.setAttribute("aria-busy", String(refreshing));
    for (const [selector, property, value] of [
      ["#refresh", "disabled", state.busy || state.preparing || state.stopping],
      ["#stop", "hidden", !(state.preparing || snapshot?.run?.canStop)],
      [
        "#stop",
        "disabled",
        state.stopping || !(state.preparing || snapshot?.run?.canStop),
      ],
      ["#settings", "disabled", state.busy],
      [
        "#loading",
        "hidden",
        Boolean(snapshot?.edition) || !(state.busy || state.preparing),
      ],
    ]) {
      const control = $(selector, root);
      if (control[property] !== value) control[property] = value;
    }
    queueExposure();
    const signature = JSON.stringify(
      loading
        ? ["edition-pending"]
        : [
            snapshot?.edition && {
              day: snapshot.edition.day,
              stories: snapshot.edition.stories,
            },
            snapshot?.feedback,
            snapshot?.run?.error,
            state.busy,
          ],
    );
    if (signature === editionSignature) return;
    editionSignature = signature;
    cardObserver?.disconnect();
    visibleCards.clear();
    edition.replaceChildren();
    if (loading) {
      edition.append(editionPlaceholder());
      return;
    }
    if (!snapshot) {
      edition.append(status("Connecting to your local News service.", "loading"));
      return;
    }
    if (snapshot.run?.error)
      edition.append(
        text(
          "p",
          `${snapshot.run.error} Retry Stop to cancel the owned run. If it still fails, reconnect to the service and try Stop again.`,
          "warning",
        ),
      );
    if (!snapshot.edition) {
      if (snapshot.preferences.value.sources.length) {
        const waiting = status(
          "No edition yet",
          "Your daily edition is prepared after 6 a.m. You can also refresh now.",
        );
        waiting.append(button("Refresh edition", refresh, "primary"));
        edition.append(waiting);
      } else {
        edition.append(status("No stories yet", "Add a source to begin.", true));
      }
      return;
    }
    const editionData = snapshot.edition;
    const wrap = root.createElement("div");
    wrap.className = "edition";
    if (editionData.day !== today()) {
      const head = root.createElement("header");
      head.className = "edition-head";
      head.append(
        text("p", "EDITION · " + editionData.day),
        text("p", "This edition is from an earlier day. Refresh for today."),
      );
      wrap.append(head);
    }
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
    end.append(text("span", "That’s this edition."));
    end.append(button("Reset dismissed stories", resetDismissed, "quiet"));
    wrap.append(end);
    edition.append(wrap);
    for (const card of edition.querySelectorAll(".story")) cardObserver?.observe(card);
  }

  function relativeTime(timestamp) {
    const seconds = Math.round((timestamp - Date.now()) / 1000);
    if (seconds >= -30 && seconds <= 0) return "just now";
    if (seconds > 0) return "just now";
    const minutes = Math.round(Math.abs(seconds) / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    if (days === 1) return "yesterday";
    return `${days} days ago`;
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
          : "Preference saved for future curation.",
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
    const generation = ++refreshGeneration;
    notice("");
    render();
    try {
      const visit = activeVisit;
      const acknowledged = visit && (await acknowledgeVisit(visit));
      if (generation !== refreshGeneration) return;
      if (visit && !acknowledged)
        throw Object.assign(
          new Error("Could not record this visit. Try Refresh again when connected."),
          { code: "UNAVAILABLE" },
        );
      await call("prepare", acknowledged ? { visitId: visit.id } : {});
      notice("Your edition is up to date.");
    } catch (error) {
      if (generation === refreshGeneration) handleError(error, true);
    } finally {
      if (generation === refreshGeneration) {
        state.preparing = false;
        render();
      }
    }
  }

  async function stop() {
    if (state.stopping) return;
    state.stopping = true;
    refreshGeneration++;
    state.preparing = false;
    render();
    try {
      await call("stop", {});
      notice("Run stopped.");
    } catch (error) {
      handleError(error, true);
      notice("Could not stop the run. Retry Stop when the service is available.", true);
    } finally {
      state.stopping = false;
      render();
    }
  }

  function handleError(error, recoverEdition = false) {
    if (error.obsolete) return;
    if (recoverEdition) {
      refreshGeneration++;
      state.preparing = false;
      state.editionFailed = true;
      state.connected = error.code !== "UNAVAILABLE";
    }
    if (error.code === "CONFLICT") {
      $("#draft-error", root).textContent =
        "Preferences changed elsewhere. Your draft is preserved. Close and reopen settings to load the latest version before saving again.";
      $("#draft-error", root).hidden = false;
    } else notice(error.message || "The operation failed. Try again.", true);
    render();
  }

  function openSettings() {
    state.draft = structuredClone(state.snapshot.preferences.value);
    state.draftRevision = state.snapshot.preferences.revision;
    $("#draft-error", root).hidden = true;
    renderSettings();
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    $("#sources", root).querySelector("button")?.focus();
  }

  function renderSettings() {
    if (!state.draft) return;
    const sources = $("#sources", root);
    sources.replaceChildren();
    state.draft.sources.forEach((source, index) => {
      sources.append(
        button(
          source.label,
          () =>
            sourceEditor.open(
              source,
              (updated) => {
                state.draft.sources[index] = updated;
                renderSettings();
              },
              () => {
                state.draft.sources.splice(index, 1);
                renderSettings();
              },
            ),
          "source-row",
        ),
      );
    });
    const issues = [...(state.snapshot?.warnings || [])].filter(
      (message) =>
        typeof message === "string" &&
        message.trim() &&
        !state.snapshot.preferences.value.sources.some(
          (source) => source.label.trim() === message.trim().replace(/:$/, "").trim(),
        ),
    );
    if (state.snapshot?.preferenceError) issues.unshift(state.snapshot.preferenceError);
    const issueList = $("#settings-warnings", root);
    issueList.replaceChildren(
      ...issues.map((message) => text("p", message, "warning")),
    );
    $("#settings-issues", root).hidden = issues.length === 0;
    $("#edition-size", root).value = state.draft.editionSize;
  }

  function validateDraft() {
    const draft = state.draft;
    const size = Number($("#edition-size", root).value);
    if (!Number.isSafeInteger(size) || size < 1)
      return "Choose a positive whole number of stories.";
    if (draft.sources.length > 20) return "You can add at most 20 sources.";
    if (
      draft.sources.some((source) => !source.label.trim() || source.label.length > 100)
    )
      return "Each source needs a label of at most 100 characters.";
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
      if (failure.code === "CONFLICT") await load();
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
      if (error.obsolete) return;
      handleError(error, true);
      notice("News is disconnected. Reconnect to restore your edition.", true);
    }
  }

  async function poll() {
    if (root.visibilityState === "visible" && !state.stopped) {
      if (activeVisit) acknowledgeVisit(activeVisit);
      try {
        await call("status", {});
        render();
        queueExposure();
      } catch (error) {
        handleError(error, true);
      }
    }
  }

  function visibilityChanged() {
    activate();
    poll();
  }

  function reconnect() {
    if (activeVisit) acknowledgeVisit(activeVisit);
    queueExposure();
    if (state.connected) return;
    load();
  }
  for (const id of ["refresh", "stop", "settings"]) {
    const control = $("#" + id, root);
    control.replaceChildren(createIcon(root, id));
    control.title = control.getAttribute("aria-label");
  }
  $("#refresh", root).addEventListener("click", refresh);
  $("#stop", root).addEventListener("click", stop);
  $("#settings", root).addEventListener("click", openSettings);
  const closeDialog = () => {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  };
  $("#close-settings", root).addEventListener("click", closeDialog);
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
  root.addEventListener("visibilitychange", visibilityChanged);
  root.defaultView?.addEventListener("online", reconnect);
  root.defaultView?.addEventListener("focus", reconnect);
  const timers = root.defaultView || globalThis;
  state.timer = timers.setInterval(poll, 12000);
  areaObserver?.observe(area);
  activate();
  load();
  return {
    refresh,
    stop,
    openSettings,
    destroy() {
      state.stopped = true;
      refreshGeneration++;
      state.preparing = false;
      sourceEditor.destroy();
      areaObserver?.disconnect();
      cardObserver?.disconnect();
      activeVisit = null;
      visibleCards.clear();
      timers.clearInterval(state.timer);
      root.removeEventListener("visibilitychange", visibilityChanged);
      root.defaultView?.removeEventListener("online", reconnect);
      root.defaultView?.removeEventListener("focus", reconnect);
    },
  };
}

if (typeof document !== "undefined" && document.querySelector("#edition"))
  mount(document);
