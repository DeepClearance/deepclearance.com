const $ = (id) => document.getElementById(id);
const form = $("editor");
const fields = form.elements;
let token;
let revision = 0;
let image;
let storyArt;
let lockedSlug;
let busy = false;
let stories = new Map();

async function request(path, options = {}) {
  const { headers, ...init } = options;
  const response = await fetch(`/api/editor/${path}`, {
    ...init, headers: token ? { ...headers, authorization: `Bearer ${token}` } : { ...headers },
    credentials: "same-origin",
  });
  if (!response.ok) throw new Error((await response.json()).error);
  return response;
}

function row(container, fieldSpecs, values = {}) {
  const element = document.createElement("div");
  for (const [name, label, type] of fieldSpecs) {
    const wrapper = document.createElement("label");
    wrapper.textContent = label;
    const input = document.createElement("input");
    input.type = type;
    input.dataset.field = name;
    input.value = values[name] || "";
    wrapper.append(input);
    element.append(wrapper);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.onclick = () => element.remove();
  element.append(remove);
  $(container).append(element);
}

const sourceFields = [["title", "Source name", "text"], ["url", "Source URL", "url"]];
const updateFields = [["date", "Correction date", "date"], ["text", "Correction", "text"]];
const readRows = (id) => [...$(id).children].map((element) =>
  Object.fromEntries([...element.querySelectorAll("input")].map(input => [input.dataset.field, input.value])));

function load(story = {}) {
  form.reset();
  revision = story.revision || 0;
  lockedSlug = story.slug;
  image = story.image || null;
  storyArt = story.cardArtwork || null;
  fields.storyArtKind.value = storyArt?.kind || "photo";
  fields.storyArtCredit.value = storyArt?.credit || "";
  fields.storyArtDescription.value = storyArt?.description || "";
  $("story-art-status").textContent = storyArt ? "Story artwork attached." : "No artwork. The card uses the standard editorial artwork.";
  fields.slug.readOnly = Boolean(lockedSlug);
  for (const name of ["slug", "title", "summary", "date", "xCopy"]) fields[name].value = story[name] || "";
  fields.article.value = story.paragraphs?.join("\n\n") || "";
  fields.alt.value = image?.alt || "";
  $("image-status").textContent = image ? "Card uploaded" : "";
  $("sources").replaceChildren();
  $("updates").replaceChildren();
  (story.sources || []).forEach(source => row("sources", sourceFields, source));
  (story.updates || []).forEach(update => row("updates", updateFields, update));
  renderEvidence(story.claims);
  $("x-preview-feedback").textContent = lockedSlug
    ? "Preview shows the saved draft. Live X review is for website-published editions only."
    : "Select or save a Dispatch to preview its X post.";
}

function renderEvidence(claims) {
  $("evidence").hidden = !claims?.length;
  $("evidence-rows").replaceChildren(...(claims || []).map((claim, index) => {
    const item = document.createElement("p");
    item.textContent = `${index + 1}. ${claim.claim} | quote: "${claim.quote}" | ${claim.sourceUrl} | fetched ${claim.fetchedAt} | sha256 ${String(claim.sha256).slice(0, 16)} | ${claim.primary && claim.quoteFound ? "checked" : "NOT CHECKED"}`;
    return item;
  }));
}

async function refreshPipeline() {
  const state = await (await request("pipeline")).json();
  $("pipeline-mode").textContent = `Mode: ${state.mode}${state.mode === "queue" && state.autoRequested ? " (auto requested but AUTO_POSTING_ENABLED is not true)" : ""}`
    + ` · kill switch ${state.killSwitch ? "ON" : "off"} · cap ${state.cadence.maxPerHour}/hour, ${state.cadence.postsPerDay}/day, gap ${state.cadence.minGapMinutes} min`
    + (state.gate ? ` · next post waits: ${state.gate.reason}` : "") + (state.scheduled.length ? ` · ${state.scheduled.length} approved post(s) scheduled` : "");
  $("kill-switch").textContent = state.killSwitch ? "Resume X posting" : "Stop all X posting";
  $("kill-switch").onclick = () => action(async () => {
    await request("kill-switch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: !state.killSwitch }) });
    await refreshPipeline();
  });
  $("pipeline-items").replaceChildren(...state.items.slice(0, 30).map((item) => {
    const story = stories.get(item.slug);
    const line = document.createElement(story ? "button" : "p");
    if (story) {
      line.type = "button";
      line.onclick = () => { if (!busy) load(story); };
    }
    const reasons = JSON.parse(item.reasons || "[]");
    line.textContent = `${item.slug} · ${item.status}${reasons.length ? ` · ${reasons.join(" ")}` : ""}`;
    return line;
  }));
}

// Outcome of Connect X, set by the newsroom callback as a fixed code (never text from X).
const connectOutcomes = {
  connected: "X connected. Nothing was posted; posts still need approval.",
  state: "X connection failed: the sign-in link was invalid or already used. Choose Connect X again.",
  expired: "X connection expired. Choose Connect X again and finish within 10 minutes.",
  browser: "X connection failed: finish Connect X in the same browser that started it.",
  denied: "X connection cancelled on X.",
  busy: "An X post is sending. Try Connect X again when it finishes.",
  exchange: "X did not accept the authorization. Check the X app's callback URL and try again.",
  offline: "X returned no refresh token. The X app must allow offline.access.",
  account: "X did not confirm which account was authorized. Try again.",
  "wrong-account": "That X account is not Deep Clearance (X_ACCOUNT_ID). The existing connection was kept.",
};
let connectNotice = "";
if (globalThis.location?.search) {
  const params = new URLSearchParams(location.search);
  const outcome = params.get("x") || params.get("x_error");
  if (outcome) {
    connectNotice = connectOutcomes[outcome] || "X connection failed.";
    history.replaceState(null, "", location.pathname);
  }
}

async function refreshConnection() {
  const x = await (await request("x-connection")).json();
  const who = x.username ? `@${x.username} (${x.accountId})` : x.accountId ? `account ${x.accountId}` : "";
  $("x-connection").textContent = !x.clientReady ? "Not connected: the X app credentials are not set on the Worker."
    : x.connected ? `Connected${who ? ` as ${who}` : ""}${x.source === "legacy-seed" ? " (legacy secret; reconnect from here to move it into the newsroom)" : ""}`
      + (x.connectedBy ? ` · by ${x.connectedBy} ${new Date(x.connectedAt).toLocaleString()}` : "")
    : "Not connected.";
  $("x-callback").textContent = x.canConnect ? `Callback URL on the X app: ${x.callbackUrl}` : "";
  $("connect-x").hidden = !(x.clientReady && x.canConnect);
  $("connect-x").textContent = x.connected ? "Reconnect X" : "Connect X";
}

$("connect-x").onclick = () => action(async () => {
  const { authorizeUrl } = await (await request("x-connect", { method: "POST" })).json();
  location.assign(authorizeUrl);
});

async function refresh() {
  const records = await (await request("dispatches")).json();
  stories = new Map(records.map(story => [story.slug, story]));
  $("stories").replaceChildren(...records.map(story => {
    const button = document.createElement("button");
    button.textContent = `${story.title || story.slug} · ${story.published ? "Published" : "Draft"}`;
    button.onclick = () => { if (!busy) load(story); };
    return button;
  }));
}

function article() {
  return {
    revision, title: fields.title.value, summary: fields.summary.value, date: fields.date.value,
    xCopy: fields.xCopy.value, paragraphs: fields.article.value.split(/\n\s*\n/).filter(Boolean),
    sources: readRows("sources"), updates: readRows("updates"),
    image: image ? { key: image.key, alt: fields.alt.value } : null,
    cardArtwork: storyArt ? { key: storyArt.key, kind: fields.storyArtKind.value,
      credit: fields.storyArtCredit.value, description: fields.storyArtDescription.value } : null,
  };
}

async function action(fn) {
  if (busy) return;
  busy = true;
  $("status").textContent = "";
  try { await fn(); } catch (error) { $("status").textContent = error.message; }
  finally { busy = false; }
}

async function enter(me) {
  $("whoami").textContent = `Signed in as ${me.user} (${me.method})`;
  await refresh();
  await refreshPipeline();
  await refreshConnection();
  $("login").hidden = true;
  $("workspace").hidden = false;
  load();
  $("status").textContent = connectNotice;
  connectNotice = "";
}

// The key is sent once to open a session (HttpOnly cookie) and then dropped; it is never stored.
$("login").onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    token = $("key").value || undefined;
    $("key").value = "";
    try { await enter(await (await request("session", { method: "POST" })).json()); }
    finally { token = undefined; }
  });
};

// Back from Connect X, or a reload: resume the session cookie if it is still valid.
action(async () => {
  try { await enter(await (await request("whoami")).json()); }
  catch { $("status").textContent = connectNotice ? `${connectNotice} Sign in to continue.` : ""; }
});

$("logout").onclick = () => {
  if (busy) return;
  fetch("/api/editor/session", { method: "DELETE", credentials: "same-origin" }).finally(() => location.reload());
};
$("new").onclick = () => { if (!busy) load(); };
$("clear-story-art").onclick = () => {
  if (busy) return;
  storyArt = null;
  fields.storyArt.value = "";
  fields.storyArtCredit.value = "";
  fields.storyArtDescription.value = "";
  $("story-art-status").textContent = "Story artwork will be removed when you save the draft.";
};
$("add-source").onclick = () => row("sources", sourceFields);
$("add-update").onclick = () => row("updates", updateFields);
$("deploy").onclick = () => action(async () => {
  const result = await (await request("deploy", { method: "POST" })).json();
  $("status").textContent = result.queued ? "Site update queued." : "GitHub did not accept the deployment request.";
});
$("export").onclick = () => action(async () => {
  const response = await request("export");
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = href;
  link.download = "deep-clearance-editions.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
});

$("preview").onclick = () => action(async () => {
  const story = article();
  const preview = $("preview-content");
  preview.replaceChildren();
  function add(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    preview.append(element);
    return element;
  }
  add("h1", story.title);
  add("p", story.summary);
  add("p", story.date);
  const card = fields.card.files[0];
  if (card || story.image) {
    const blob = card || await (await request(`media/${story.image.key}`)).blob();
    const src = URL.createObjectURL(blob);
    const img = add("img", "");
    img.alt = fields.alt.value;
    img.src = src;
    $("preview-dialog").addEventListener("close", () => URL.revokeObjectURL(src), { once: true });
  }
  story.paragraphs.forEach(paragraph => add("p", paragraph));
  story.sources.forEach(source => add("p", `${source.title} · ${source.url}`));
  story.updates.forEach(update => add("p", `${update.date} · ${update.text}`));
  $("preview-dialog").showModal();
});

form.onsubmit = (event) => {
  event.preventDefault();
  const publish = event.submitter?.id === "publish";
  action(async () => {
    const artFile = fields.storyArt.files[0];
    if ((artFile || storyArt) && (!fields.storyArtCredit.value.trim() || !fields.storyArtDescription.value.trim())) {
      $("story-art-status").textContent = "Add a credit and description for the story artwork before saving.";
      return;
    }
    if (artFile) {
      if (!["image/png", "image/jpeg"].includes(artFile.type) || artFile.size > 2_000_000) {
        $("story-art-status").textContent = "Use a PNG or JPEG up to 2 MB.";
        return;
      }
      if (publish) {
        $("story-art-status").textContent = "Save the draft and preview the new artwork before publishing.";
        return;
      }
      storyArt = await (await request("media", {
        method: "POST", headers: { "content-type": artFile.type }, body: artFile,
      })).json();
      fields.storyArt.value = "";
    }
    const card = fields.card.files[0];
    if (card) {
      image = await (await request("media", {
        method: "POST", headers: { "content-type": card.type }, body: card,
      })).json();
      fields.card.value = "";
      $("image-status").textContent = "Card uploaded";
    }
    const response = await request(`dispatches/${encodeURIComponent(fields.slug.value)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...article(), publish }),
    });
    const saved = await response.json();
    load(saved);
    $("status").textContent = !publish ? saved.cardWarning || "Draft saved."
      : saved.deployment.queued ? "Published in the newsroom. Site update queued."
      : "Published in the newsroom. Use Retry site update to deploy.";
    if (saved.cardWarning) $("image-status").textContent = saved.cardWarning;
    await refresh();
  });
};

function download(name, blob) {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
$("ledger").onclick = () => action(async () => {
  download("deep-clearance-approvals.md", await (await request("ledger?format=holds")).blob());
});
$("quality").onclick = () => action(async () => {
  download("deep-clearance-quality.json", await (await request("quality")).blob());
});

async function xPreviewAction(fn, progress) {
  const feedback = $("x-preview-feedback");
  if (busy) {
    feedback.textContent = "The newsroom is still working. Try again in a moment.";
    return;
  }
  busy = true;
  feedback.textContent = progress;
  try {
    await fn();
    feedback.textContent = "";
  } catch (error) {
    feedback.textContent = error.message || "Couldn't open the X preview. Try again.";
  } finally {
    busy = false;
  }
}

$("preview-x-draft").onclick = () => xPreviewAction(async () => {
  if (!lockedSlug) throw new Error("Save the Dispatch before previewing its X post.");
  const preview = await (await request(`x-draft-preview/${encodeURIComponent(lockedSlug)}`)).json();
  const dialog = $("x-draft-dialog");
  $("x-draft-revision").textContent = `Saved revision ${preview.revision}. Unsaved edits are not shown. This cannot publish.`;
  $("x-draft-copy").textContent = preview.text || "No X copy saved.";
  $("x-draft-length").textContent = `${preview.length} of ${preview.maxLength} weighted characters`
    + (preview.length > preview.maxLength ? " · Too long for X" : "");
  $("x-draft-url").textContent = `${preview.url} ${preview.published ? "(check site deployment before posting)" : "(planned destination for this draft)"}`;
  const sources = preview.sources.map(({ title, url }) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = url;
    a.textContent = title ? `${title} · ${url}` : url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    li.append(a);
    return li;
  });
  if (!sources.length) {
    const li = document.createElement("li");
    li.textContent = "No source links saved.";
    sources.push(li);
  }
  $("x-draft-sources").replaceChildren(...sources);
  const card = $("x-draft-image");
  const cardStatus = $("x-draft-image-status");
  card.hidden = true;
  card.removeAttribute("src");
  card.alt = "";
  cardStatus.textContent = "No image attached. X may show its own preview of the article link.";
  if (preview.image) {
    try {
      const blob = await (await request(`media/${preview.image.key}`)).blob();
      const src = URL.createObjectURL(blob);
      card.src = src;
      card.alt = preview.image.alt || "";
      card.hidden = false;
      cardStatus.textContent = preview.image.alt ? `Alt text: ${preview.image.alt}` : "Image attached, but alt text is missing.";
      dialog.addEventListener("close", () => URL.revokeObjectURL(src), { once: true });
    } catch {
      cardStatus.textContent = "The saved image could not be loaded. Verify the attachment before publishing.";
    }
  }
  dialog.showModal();
}, "Loading the saved X draft…");

$("review-x").onclick = () => xPreviewAction(async () => {
  if (!lockedSlug) throw new Error("Save the Dispatch before reviewing its X post.");
  const path = `x/${encodeURIComponent(lockedSlug)}`;
  const review = await (await request(path)).json();
  $("x-copy").textContent = review.text;
  $("x-revision").textContent = review.published
    ? `Saved revision ${review.revision}, published on the website. Unsaved edits are not included.`
    : `Saved revision ${review.revision}, not yet on the website. Approving publishes it to the website and posts to X once the page is live. Unsaved edits are not included.`
      + (review.siteProblem ? ` Cannot publish yet: ${review.siteProblem}` : "");
  $("x-length").textContent = `${review.length} of ${review.maxLength} weighted characters (the link counts as 23)`;
  const dialog = $("x-dialog");
  const card = $("x-card");
  card.hidden = true;
  if (review.image) {
    const blob = await (await request(`media/${review.image.key}`)).blob();
    card.src = URL.createObjectURL(blob);
    card.alt = review.image.alt;
    card.hidden = false;
    dialog.addEventListener("close", () => URL.revokeObjectURL(card.src), { once: true });
  }
  const send = $("send-x");
  const reject = $("reject-x");
  const status = $("x-status");
  status.textContent = review.postUrl ? `Published: ${review.postUrl}`
    : !review.canApprove ? "Only a named approver can decide on X posts."
    : !review.configured ? "X account setup required."
    : review.siteProblem ? "Complete the Dispatch and save it before approving."
    : review.length > review.maxLength ? "Too long for X. Shorten the X copy and save again."
    : ["sending", "uncertain"].includes(review.status) ? "Check the X account before retrying." : "";
  send.disabled = !review.canApprove || !review.configured || !review.text || review.length > review.maxLength || Boolean(review.siteProblem)
    || !["ready", "failed"].includes(review.status);
  reject.disabled = !review.canApprove || !review.text || review.status === "posted";
  const decide = async (decision) => {
    send.disabled = true;
    reject.disabled = true;
    status.textContent = decision === "approve" ? "Recording approval and publishing…" : "Recording rejection…";
    try {
      const outcome = await (await request(path, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: review.revision, text: review.text, decision, note: $("x-note").value }),
      })).json();
      const site = outcome.website ? `Website edition ${outcome.website.revision} published${outcome.website.deployment.queued ? "" : " (site update will be retried)"}. ` : "";
      status.textContent = decision === "approve" && outcome.status === "scheduled" ? `Approved. ${site}X post scheduled: ${outcome.reason} It goes out automatically. (ledger ${outcome.ref})`
        : decision === "approve" ? `Approved. ${site}Posted: ${outcome.postUrl} (ledger ${outcome.ref})`
        : `Rejected (ledger ${outcome.ref})`;
      if (outcome.website) await refresh();
    } catch (error) {
      status.textContent = error.message;
    }
  };
  send.onclick = () => decide("approve");
  reject.onclick = () => decide("reject");
  dialog.showModal();
}, "Loading the live X review…");
