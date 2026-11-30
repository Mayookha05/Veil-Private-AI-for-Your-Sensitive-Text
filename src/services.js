// Firebase products around the AI core: Remote Config, Anonymous Auth, Firestore.
// Each one is optional at runtime. If a product isn't enabled in the console yet,
// Veil logs it, shows it in the status row, and the core redact/run flow keeps working.
import {
  getRemoteConfig,
  fetchAndActivate,
  activate,
  getString,
  onConfigUpdate,
} from 'firebase/remote-config';
// The web-extension build of Auth: the default build loads remote scripts for
// popup sign-in, which Manifest V3 forbids.
import { getAuth, signInAnonymously, onAuthStateChanged } from 'firebase/auth/web-extension';
import {
  getFirestore,
  collection,
  addDoc,
  deleteDoc,
  doc,
  getDocs,
  query,
  orderBy,
  limit,
  serverTimestamp,
} from 'firebase/firestore';
import { app } from './firebase.js';
import { compileExtraPatterns, findRegexSpans } from './redact.js';

// ---------- Remote Config ----------

/** In-app defaults, used until (or if) Remote Config answers. */
export const RC_DEFAULTS = {
  // JSON array of extra redaction patterns: [{ "type": "EMPID", "pattern": "EMP-\\d{5}" }]
  extra_patterns: '[]',
  // Route selected when the panel opens: "auto" (hybrid), "private" or "deep".
  default_route: 'auto',
  // Cloud model for the Deep route. Empty uses VITE_CLOUD_MODEL / the SDK default.
  cloud_model: '',
};

let rc;

function readConfig() {
  const get = (key) => (rc ? getString(rc, key) : RC_DEFAULTS[key]);
  const { rules, errors } = compileExtraPatterns(get('extra_patterns'));
  const route = get('default_route').trim().toLowerCase();
  return {
    extraRules: rules,
    extraPatternErrors: errors,
    extraPatternTypes: rules.map((r) => r.type),
    defaultRoute: ['auto', 'private', 'deep'].includes(route) ? route : 'auto',
    cloudModel: get('cloud_model').trim(),
  };
}

/**
 * Fetch Remote Config on start, then listen for real-time updates, so a change
 * published in the console shows up in the open panel within seconds.
 * onChange(config, why) is called with the initial config and after every update.
 */
export async function startRemoteConfig(onChange, onStatus) {
  if (!app) {
    onChange(readConfig(), 'defaults');
    return;
  }
  try {
    rc = getRemoteConfig(app);
    rc.defaultConfig = RC_DEFAULTS;
    rc.settings.minimumFetchIntervalMillis = Number(import.meta.env.VITE_RC_FETCH_INTERVAL_MS || 60000);
    rc.settings.fetchTimeoutMillis = 10000;
    onChange(readConfig(), 'defaults');
    await fetchAndActivate(rc);
    onChange(readConfig(), 'fetched');
    onStatus?.('ok');
  } catch (err) {
    console.warn('Veil: Remote Config fetch failed, using defaults.', err);
    onStatus?.('error', err);
    return;
  }
  try {
    onConfigUpdate(rc, {
      next: async () => {
        await activate(rc);
        onChange(readConfig(), 'live');
      },
      error: (err) => console.warn('Veil: Remote Config real-time updates unavailable.', err),
      complete: () => {},
    });
  } catch (err) {
    console.warn('Veil: Remote Config real-time updates unavailable.', err);
  }
}

/** Manual refresh (the ↻ button), ignoring the fetch interval. */
export async function refreshRemoteConfig() {
  if (!rc) throw new Error('Remote Config is not available.');
  const saved = rc.settings.minimumFetchIntervalMillis;
  rc.settings.minimumFetchIntervalMillis = 0;
  try {
    await fetchAndActivate(rc);
  } finally {
    rc.settings.minimumFetchIntervalMillis = saved;
  }
  return readConfig();
}

// ---------- Anonymous Auth ----------

let auth;
let currentUser = null;

/** Sign in anonymously at startup. Resolves to the user, or null if Auth isn't enabled. */
export async function startAuth() {
  if (!app) return null;
  auth = getAuth(app);
  // Reuse the persisted anonymous user if there is one.
  await new Promise((resolve) => {
    const stop = onAuthStateChanged(auth, (user) => {
      currentUser = user;
      stop();
      resolve();
    });
  });
  if (!currentUser) {
    const cred = await signInAnonymously(auth);
    currentUser = cred.user;
  }
  return currentUser;
}

// ---------- Firestore: saved task templates ----------
// Stored at users/{uid}/templates/{id} as { name, task, route, createdAt }.
// Only the task instruction is saved, never the pasted text, and Veil refuses to
// save an instruction that contains anything a redaction pattern would hide.

let db;
function templatesRef() {
  if (!currentUser) throw new Error('Not signed in, so templates are unavailable.');
  db ??= getFirestore(app);
  return collection(db, 'users', currentUser.uid, 'templates');
}

export function templateHasPersonalData(task, extraRules = []) {
  return findRegexSpans(task, extraRules).length > 0;
}

export async function listTemplates() {
  const snap = await getDocs(query(templatesRef(), orderBy('createdAt', 'desc'), limit(50)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function saveTemplate({ name, task, route }) {
  const ref = await addDoc(templatesRef(), {
    name: String(name).slice(0, 60),
    task: String(task).slice(0, 500),
    route: ['auto', 'private', 'deep'].includes(route) ? route : 'auto',
    createdAt: serverTimestamp(),
  });
  return ref.id;
}

export async function deleteTemplate(id) {
  await deleteDoc(doc(templatesRef(), id));
}
