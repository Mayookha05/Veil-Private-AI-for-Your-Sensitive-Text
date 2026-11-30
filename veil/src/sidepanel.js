// Veil side panel UI: paste -> redact -> check & fix -> run -> restore.
import { missingConfig } from './firebase.js';
import {
  onDeviceAvailability,
  prepareOnDevice,
  detectEntities,
  buildTaskPrompt,
  runTask,
  explainError,
  setCloudModel,
  getCloudModelName,
  planRoute,
} from './ai.js';
import { Redactor } from './redact.js';
import {
  RC_DEFAULTS,
  startRemoteConfig,
  refreshRemoteConfig,
  startAuth,
  listTemplates,
  saveTemplate,
  deleteTemplate,
  templateHasPersonalData,
} from './services.js';
import { SAMPLES } from './samples.js';

const $ = (id) => document.getElementById(id);
const el = {
  nanoStatus: $('nano-status'),
  setupError: $('setup-error'),
  toast: $('toast'),
  sample: $('sample-select'),
  input: $('input'),
  redactBtn: $('redact-btn'),
  redactBadge: $('redact-badge'),
  progress: $('progress'),
  emptyState: $('empty-state'),
  previewCard: $('preview-card'),
  preview: $('preview'),
  hiddenCount: $('hidden-count'),
  hideSelection: $('hide-selection'),
  resetFixes: $('reset-fixes'),
  fixNote: $('fix-note'),
  mappingBody: $('mapping').querySelector('tbody'),
  runCard: $('run-card'),
  templateSelect: $('template-select'),
  saveTemplate: $('save-template'),
  deleteTemplate: $('delete-template'),
  task: $('task'),
  chips: $('task-chips'),
  cloudModelName: $('cloud-model-name'),
  runBtn: $('run-btn'),
  outputCard: $('output-card'),
  sourceBadge: $('source-badge'),
  output: $('output'),
  rawOutput: $('raw-output'),
  copyBtn: $('copy-btn'),
  restoreNote: $('restore-note'),
  routeReason: $('route-reason'),
  receipt: $('receipt'),
  sentPrompt: $('sent-prompt'),
  error: $('error'),
  stRc: $('st-rc'),
  rcRefresh: $('rc-refresh'),
  stAuth: $('st-auth'),
  stDb: $('st-db'),
};

/**
 * Session state. Lives only in this panel's memory; nothing here is stored.
 * {
 *   sourceText, nanoEntities, usedNano, nanoProblem,
 *   allow: Set of values the user chose to show, manual: [{ text, type }] the user hid,
 *   redactor, redactedDoc
 * }
 */
let state = null;

/** Current Remote Config values (see services.js). */
let config = {
  extraRules: [],
  extraPatternErrors: [],
  extraPatternTypes: [],
  defaultRoute: RC_DEFAULTS.default_route,
  cloudModel: '',
};

const ROUTE_NAMES = { auto: 'Auto', private: 'Private', deep: 'Deep' };
let signedIn = false;
let templates = [];

// ---------- small UI helpers ----------

function showError(err, { info = false } = {}) {
  el.error.classList.toggle('info', info);
  if (!err) {
    el.error.hidden = true;
    el.error.textContent = '';
    return;
  }
  if (!info) console.error('Veil:', err);
  el.error.hidden = false;
  el.error.textContent = typeof err === 'string' ? err : explainError(err);
}

let toastTimer;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), 6000);
}

function setBusy(button, busy, label) {
  button.disabled = busy;
  button.classList.toggle('busy', busy);
  if (label) button.textContent = label;
}

function showProgress(text) {
  el.progress.hidden = !text;
  el.progress.textContent = text || '';
}

function setStatus(chip, status, title) {
  chip.className = `dot-chip ${status}`;
  chip.title = title;
}

function currentRoute() {
  return document.querySelector('input[name="route"]:checked').value;
}

function setRoute(route) {
  const input = document.querySelector(`input[name="route"][value="${route}"]`);
  if (input) input.checked = true;
}

// ---------- setup ----------

if (missingConfig.length) {
  el.setupError.hidden = false;
  el.setupError.textContent = `Firebase is not configured. Copy .env.example to .env, fill in ${missingConfig.join(', ')}, then run npm run build and reload the extension.`;
}

for (const name of Object.keys(SAMPLES)) el.sample.append(new Option(name, name));
el.sample.addEventListener('change', () => {
  if (!el.sample.value) return;
  el.input.value = SAMPLES[el.sample.value];
  el.sample.value = '';
  invalidate();
});

el.cloudModelName.textContent = getCloudModelName();
refreshNanoStatus();
startServices();

async function refreshNanoStatus() {
  const status = await onDeviceAvailability();
  const labels = {
    available: ['Nano ready', 'ok'],
    downloadable: ['Nano: downloads on first use', ''],
    downloading: ['Nano downloading…', ''],
    unavailable: ['Nano unavailable', 'warn'],
    unsupported: ['Nano not supported', 'warn'],
  };
  const [text, cls] = labels[status] || [`Nano: ${status}`, ''];
  el.nanoStatus.textContent = text;
  el.nanoStatus.className = `pill ${cls}`;
  el.nanoStatus.title =
    status === 'available'
      ? 'Gemini Nano is on this device and ready.'
      : status === 'unsupported' || status === 'unavailable'
        ? 'On-device AI needs desktop Chrome 139+ with enough free disk space. Redaction falls back to patterns only.'
        : 'Gemini Nano will download the first time you click Redact.';
  return status;
}

// ---------- Remote Config, Auth, Firestore ----------

function startServices() {
  if (missingConfig.length) {
    for (const chip of [el.stRc, el.stAuth, el.stDb]) setStatus(chip, 'error', 'Firebase is not configured');
    el.rcRefresh.hidden = true;
    return;
  }
  setStatus(el.stRc, 'pending', 'Remote Config: fetching…');
  setStatus(el.stAuth, 'pending', 'Signing in anonymously…');
  setStatus(el.stDb, 'pending', 'Waiting for sign-in…');

  startRemoteConfig(applyConfig, (status, err) => {
    if (status === 'ok') setStatus(el.stRc, 'ok', rcTitle());
    else setStatus(el.stRc, 'error', `Remote Config unavailable, using built-in defaults. ${err?.message || ''}`);
  });

  startAuth()
    .then((user) => {
      signedIn = !!user;
      setStatus(el.stAuth, 'ok', `Signed in anonymously (${user.uid.slice(0, 6)}…)`);
      return loadTemplates();
    })
    .catch((err) => {
      console.warn('Veil: anonymous sign-in failed.', err);
      setStatus(el.stAuth, 'error', `Anonymous sign-in failed. Enable it in Firebase console > Authentication > Sign-in method. ${err.code || err.message}`);
      setStatus(el.stDb, 'error', 'Templates need sign-in');
    });
}

function rcTitle() {
  const parts = [`Remote Config active. Default route: ${config.defaultRoute}. Cloud model: ${getCloudModelName()}.`];
  if (config.extraPatternTypes.length) parts.push(`Extra patterns: ${config.extraPatternTypes.join(', ')}.`);
  if (config.extraPatternErrors.length) parts.push(`Problems: ${config.extraPatternErrors.join(' ')}`);
  return parts.join(' ');
}

/** Called with the initial config and after every Remote Config update. */
function applyConfig(next, why) {
  const prev = config;
  config = next;
  setCloudModel(next.cloudModel);
  el.cloudModelName.textContent = getCloudModelName();
  if (next.extraPatternErrors.length) console.warn('Veil: extra_patterns problems:', next.extraPatternErrors);

  // The route follows Remote Config on start and on live changes.
  if (why !== 'defaults' || !prev.defaultRoute) setRoute(next.defaultRoute);

  if (why === 'live' || why === 'manual') {
    const changes = [];
    if (prev.defaultRoute !== next.defaultRoute) changes.push(`default route is now ${ROUTE_NAMES[next.defaultRoute]}`);
    if (prev.cloudModel !== next.cloudModel) changes.push(`cloud model is now ${getCloudModelName()}`);
    const added = next.extraPatternTypes.filter((t) => !prev.extraPatternTypes.includes(t));
    const removed = prev.extraPatternTypes.filter((t) => !next.extraPatternTypes.includes(t));
    if (added.length) changes.push(`new redaction pattern ${added.join(', ')}`);
    if (removed.length) changes.push(`removed pattern ${removed.join(', ')}`);
    toast(changes.length ? `Remote Config updated: ${changes.join('; ')}.` : 'Remote Config is up to date.');
    setStatus(el.stRc, 'ok', rcTitle());
  }
  // New patterns apply to the open preview straight away.
  if (state) recompute();
}

el.rcRefresh.addEventListener('click', async () => {
  setStatus(el.stRc, 'pending', 'Remote Config: fetching…');
  try {
    applyConfig(await refreshRemoteConfig(), 'manual');
  } catch (err) {
    setStatus(el.stRc, 'error', `Remote Config fetch failed: ${err.message}`);
    showError(`Remote Config fetch failed: ${err.message}`);
  }
});

async function loadTemplates() {
  try {
    templates = await listTemplates();
    setStatus(el.stDb, 'ok', `Firestore: ${templates.length} saved template${templates.length === 1 ? '' : 's'}`);
    el.saveTemplate.disabled = false;
    el.saveTemplate.title = 'Save this instruction and route for later. Your pasted text is never saved.';
  } catch (err) {
    console.warn('Veil: could not load templates.', err);
    templates = [];
    setStatus(el.stDb, 'error', `Firestore unavailable: ${err.code || err.message}. Create the database and publish firestore.rules.`);
  }
  renderTemplates();
}

function renderTemplates(selectedId = '') {
  el.templateSelect.replaceChildren(new Option(templates.length ? 'Saved templates…' : 'No saved templates yet', ''));
  for (const t of templates) {
    el.templateSelect.append(new Option(`${t.name} · ${ROUTE_NAMES[t.route] || 'Auto'}`, t.id));
  }
  el.templateSelect.disabled = !templates.length;
  el.templateSelect.value = selectedId;
  el.deleteTemplate.hidden = !selectedId;
}

el.templateSelect.addEventListener('change', () => {
  const t = templates.find((x) => x.id === el.templateSelect.value);
  el.deleteTemplate.hidden = !t;
  if (!t) return;
  el.task.value = t.task;
  setRoute(t.route);
});

el.saveTemplate.addEventListener('click', async () => {
  showError(null);
  const task = el.task.value.trim();
  if (!task) return showError('Type an instruction first, then save it as a template.');
  if (templateHasPersonalData(task, config.extraRules)) {
    return showError('This instruction contains personal data (like a phone number or ID), so Veil will not save it. Remove it and try again.');
  }
  setBusy(el.saveTemplate, true, 'Saving…');
  try {
    const name = task.length > 40 ? `${task.slice(0, 38)}…` : task;
    const id = await saveTemplate({ name, task, route: currentRoute() });
    templates = await listTemplates();
    renderTemplates(id);
    setStatus(el.stDb, 'ok', `Firestore: ${templates.length} saved template${templates.length === 1 ? '' : 's'}`);
    toast('Template saved. Only the instruction and route are stored.');
  } catch (err) {
    showError(`Could not save the template: ${err.code || err.message}`);
  } finally {
    setBusy(el.saveTemplate, false, 'Save as template');
  }
});

el.deleteTemplate.addEventListener('click', async () => {
  const id = el.templateSelect.value;
  if (!id) return;
  try {
    await deleteTemplate(id);
    templates = templates.filter((t) => t.id !== id);
    renderTemplates();
  } catch (err) {
    showError(`Could not delete the template: ${err.code || err.message}`);
  }
});

// ---------- preview rendering & click-to-fix ----------

/** The input changed after redaction: the old preview no longer matches. */
function invalidate() {
  if (!state) return;
  state = null;
  el.previewCard.hidden = true;
  el.runCard.hidden = true;
  el.outputCard.hidden = true;
  el.redactBadge.hidden = true;
  el.redactBtn.textContent = 'Redact';
}
el.input.addEventListener('input', invalidate);

/** Rebuild the placeholders from the saved detections plus the user's fixes. */
function recompute() {
  const redactor = new Redactor({ extraRules: config.extraRules, allow: state.allow });
  const doc = redactor.redact(state.sourceText, state.nanoEntities, state.manual);
  const hadAnswer = !el.outputCard.hidden && state.redactedDoc && state.redactedDoc !== doc.text;
  state.redactor = redactor;
  state.redactedDoc = doc.text;

  renderPreview(doc.text, doc.spans);
  renderMapping(redactor.entries);
  const total = redactor.entries.length;
  el.hiddenCount.textContent = `${total} item${total === 1 ? '' : 's'} hidden`;
  el.resetFixes.hidden = !state.allow.size && !state.manual.length;

  const counts = redactor.sourceCounts();
  el.redactBadge.hidden = false;
  el.redactBadge.textContent = state.usedNano ? 'Nano + regex' : 'Regex only';
  el.redactBadge.className = `badge ${state.usedNano ? 'ok' : ''}`;
  el.redactBadge.title = state.usedNano
    ? `Gemini Nano found ${counts.nano}, patterns found ${counts.regex + counts.remote}, you hid ${counts.manual}.`
    : `Gemini Nano could not run (${state.nanoProblem}). Names and addresses may be missed; check the preview.`;

  // An answer made from different placeholders would restore wrongly; hide it.
  if (hadAnswer) {
    el.outputCard.hidden = true;
  }
}

function renderPreview(text, spans) {
  el.preview.replaceChildren();
  let cursor = 0;
  for (const s of spans) {
    el.preview.append(text.slice(cursor, s.start));
    const entry = state.redactor.byToken.get(s.token);
    const t = document.createElement('button');
    t.type = 'button';
    t.className = `token${entry.source === 'manual' ? ' manual' : ''}`;
    t.textContent = s.token;
    t.dataset.token = s.token;
    t.title = `Hidden: ${entry.value}. Click to show it instead.`;
    el.preview.append(t);
    cursor = s.end;
  }
  el.preview.append(text.slice(cursor));
}

const SOURCE_LABELS = { nano: 'Gemini Nano', regex: 'Pattern', remote: 'Remote Config pattern', manual: 'You' };

function renderMapping(entries) {
  el.mappingBody.replaceChildren(
    ...entries.map((e) => {
      const tr = document.createElement('tr');
      for (const v of [e.token, e.value, SOURCE_LABELS[e.source] || e.source]) {
        const td = document.createElement('td');
        td.textContent = v;
        tr.append(td);
      }
      return tr;
    }),
  );
}

// Click a placeholder: show that value instead (un-redact).
el.preview.addEventListener('click', (e) => {
  const btn = e.target.closest('button.token');
  if (!btn || !state) return;
  const entry = state.redactor.byToken.get(btn.dataset.token);
  if (!entry) return;
  if (entry.source === 'manual') {
    state.manual = state.manual.filter((m) => m.text !== entry.value);
  } else {
    state.allow.add(entry.value);
  }
  recompute();
  el.fixNote.textContent = `Showing "${entry.value}".`;
});

function selectedPreviewText() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const range = sel.getRangeAt(0);
  if (!el.preview.contains(range.commonAncestorContainer)) return '';
  return sel.toString().trim();
}

document.addEventListener('selectionchange', () => {
  el.hideSelection.disabled = !selectedPreviewText();
});
// Keep the selection when the button is pressed.
el.hideSelection.addEventListener('mousedown', (e) => e.preventDefault());

// Select missed text and hide it (redact).
el.hideSelection.addEventListener('click', () => {
  showError(null);
  const text = selectedPreviewText();
  if (!text || !state) return;
  if (/\[[A-Z]+_\d+\]/.test(text)) {
    return showError('Select only plain text, not a placeholder that is already hidden.');
  }
  if (!state.sourceText.includes(text)) {
    return showError('Could not find that selection in your text. Try selecting a shorter piece.');
  }
  state.allow.delete(text);
  if (!state.manual.some((m) => m.text === text)) state.manual.push({ text, type: 'CUSTOM' });
  window.getSelection().removeAllRanges();
  recompute();
  el.fixNote.textContent = `Hid "${text}".`;
});

el.resetFixes.addEventListener('click', () => {
  if (!state) return;
  state.allow = new Set();
  state.manual = [];
  recompute();
  el.fixNote.textContent = 'Fixes undone.';
});

// ---------- step 1: redact ----------

el.redactBtn.addEventListener('click', async () => {
  showError(null);
  const text = el.input.value;
  if (!text.trim()) {
    showError('Paste some text first, or load a fake sample.');
    el.input.focus();
    return;
  }

  setBusy(el.redactBtn, true, 'Redacting…');
  let nanoEntities = [];
  let usedNano = false;
  let nanoProblem = null;

  try {
    // Raw text goes to Gemini Nano only. If Nano can't run, Veil falls back to
    // pattern-only redaction. It never sends unredacted text to the cloud.
    if (!missingConfig.length) {
      showProgress('Preparing Gemini Nano on this device…');
      await prepareOnDevice((p) =>
        showProgress(`Downloading Gemini Nano… ${Math.round(p * 100)}% (one time only)`),
      );
      showProgress('Gemini Nano is reading your text on this device…');
      nanoEntities = await detectEntities(text);
      usedNano = true;
    } else {
      nanoProblem = 'Firebase not configured';
    }
  } catch (err) {
    nanoProblem = explainError(err);
    console.warn('Veil: Gemini Nano redaction unavailable, using patterns only.', err);
  } finally {
    showProgress(null);
    refreshNanoStatus();
  }

  state = { sourceText: text, nanoEntities, usedNano, nanoProblem, allow: new Set(), manual: [] };
  el.outputCard.hidden = true;
  recompute();
  el.fixNote.textContent = '';
  if (!usedNano && nanoProblem) {
    showError(
      `Gemini Nano isn't available here, so only patterns were used. Names and addresses may be missed: select them in the preview and click Hide selection. (${nanoProblem})`,
      { info: true },
    );
  }

  el.emptyState.hidden = true;
  el.previewCard.hidden = false;
  el.runCard.hidden = false;
  setBusy(el.redactBtn, false, 'Redact again');
});

// ---------- step 3: run ----------

el.chips.addEventListener('click', (e) => {
  if (e.target.classList.contains('chip')) {
    el.task.value = e.target.textContent;
    el.templateSelect.value = '';
    el.deleteTemplate.hidden = true;
  }
});

el.runBtn.addEventListener('click', async () => {
  showError(null);
  if (!state) return;
  if (missingConfig.length) {
    showError('Firebase is not configured. See the message at the top.');
    return;
  }
  const chosen = currentRoute();
  const taskText = el.task.value.trim() || 'Summarize this.';

  // The task is redacted too, with the same placeholders as the document.
  const task = state.redactor.redact(taskText, [], state.manual);
  if (task.spans.length) renderMapping(state.redactor.entries);
  const prompt = buildTaskPrompt(task.text, state.redactedDoc);

  // Explainable routing: decide where this can run, and why.
  setBusy(el.runBtn, true, 'Preparing…');
  const nanoStatus = await onDeviceAvailability();
  const plan = planRoute(chosen, prompt, nanoStatus);

  // Leak guard: if any hidden value is still in the prompt, nothing is sent.
  if (plan.route !== 'private') {
    const leaks = state.redactor.findLeaks(prompt);
    if (leaks.length) {
      setBusy(el.runBtn, false, 'Run');
      showError(`Stopped before sending: ${leaks.length} hidden value${leaks.length === 1 ? ' is' : 's are'} still in the prompt (${leaks.map((l) => l.token).join(', ')}). Redact again, then Run.`);
      return;
    }
  }

  const busyLabel = { private: 'Running on this device…', deep: 'Running in the cloud…', auto: 'Running (on-device first)…' }[plan.route];
  setBusy(el.runBtn, true, busyLabel);
  el.outputCard.hidden = false;
  el.output.textContent = 'Waiting for the answer…';
  el.output.classList.add('muted');
  el.rawOutput.textContent = '';
  el.sentPrompt.textContent = '';
  el.restoreNote.textContent = '';
  el.receipt.hidden = true;
  el.routeReason.hidden = true;
  el.sourceBadge.textContent = ROUTE_NAMES[chosen];
  el.sourceBadge.className = 'badge';

  try {
    if (plan.route === 'private') await prepareOnDevice();
    const { text, source } = await runTask(plan.route, prompt, (t) => {
      el.output.classList.remove('muted');
      renderAnswer(t);
    });
    el.output.classList.remove('muted');
    const restored = renderAnswer(text);
    const onDevice = source === 'on_device';

    const where = onDevice ? 'On-device · Gemini Nano' : 'Cloud · Gemini';
    el.sourceBadge.textContent = chosen === 'auto' ? `Auto → ${onDevice ? 'on-device' : 'cloud'}` : where;
    el.sourceBadge.title = where;
    el.sourceBadge.className = `badge ${onDevice ? 'ok' : 'cloud'}`;

    if (chosen === 'auto') {
      el.routeReason.hidden = false;
      el.routeReason.textContent = onDevice
        ? 'Gemini Nano was ready, so this ran on your device.'
        : plan.reason || 'Gemini Nano could not take this request, so Firebase fell back to the cloud.';
    }

    const kept = state.redactor.entries.length;
    el.receipt.hidden = false;
    el.receipt.className = `receipt ${onDevice ? 'ok' : 'cloud'}`;
    el.receipt.textContent = onDevice
      ? `Privacy receipt: nothing left this device. ${kept} personal value${kept === 1 ? '' : 's'} hidden, 0 sent.`
      : `Privacy receipt: sent ${prompt.length.toLocaleString()} characters of redacted text to Gemini. ${kept} personal value${kept === 1 ? '' : 's'} stayed on this device, 0 sent.`;
    el.sentPrompt.textContent = onDevice ? `Nothing was sent. This prompt ran on-device:\n\n${prompt}` : prompt;

    el.restoreNote.textContent = restored
      ? `${restored} real value${restored === 1 ? '' : 's'} restored on this device.`
      : 'No placeholders in the answer, nothing to restore.';
  } catch (err) {
    el.outputCard.hidden = !el.rawOutput.textContent;
    showError(err);
  } finally {
    setBusy(el.runBtn, false, 'Run');
  }
});

function renderAnswer(rawText) {
  const parts = state.redactor.restoreParts(rawText);
  el.output.replaceChildren(
    ...parts.map((p) => {
      if (!p.entry) return document.createTextNode(p.text);
      const s = document.createElement('span');
      s.className = 'restored';
      s.title = `Restored from ${p.entry.token}`;
      s.textContent = p.text;
      return s;
    }),
  );
  el.rawOutput.textContent = rawText;
  return parts.filter((p) => p.entry).length;
}

el.copyBtn.addEventListener('click', async () => {
  await navigator.clipboard.writeText(el.output.textContent);
  el.copyBtn.textContent = 'Copied';
  setTimeout(() => (el.copyBtn.textContent = 'Copy'), 1200);
});
