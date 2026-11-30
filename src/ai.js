// Every AI call in Veil goes through Firebase AI Logic, in this file.
//
//   detectEntities()  Gemini Nano, ONLY_ON_DEVICE. Finds names, addresses etc. in the
//                     raw text. Raw text never leaves the device: no cloud fallback.
//   runTask('private') Gemini Nano, ONLY_ON_DEVICE. Runs the task on redacted text.
//   runTask('deep')    Gemini in the cloud, ONLY_IN_CLOUD. Sends only redacted text.
//
// Docs: https://firebase.google.com/docs/ai-logic/hybrid-on-device-inference
import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode } from 'firebase/ai';
import { app } from './firebase.js';
import { NANO_TYPES } from './redact.js';

const ENV_CLOUD_MODEL = import.meta.env.VITE_CLOUD_MODEL || undefined; // undefined = SDK default
let cloudModel = ENV_CLOUD_MODEL;

/** Remote Config can switch the Deep route's model at runtime. Empty = .env / SDK default. */
export function setCloudModel(name) {
  const next = name || ENV_CLOUD_MODEL;
  if (next !== cloudModel) {
    cloudModel = next;
    delete models.deep; // rebuilt on the next cloud run
    delete models.auto;
  }
}

export function getCloudModelName() {
  return cloudModel || 'SDK default';
}

const LANG = [{ type: 'text', languages: ['en'] }];

let ai;
function getAi() {
  if (!app) throw new Error('Firebase is not configured. Fill in .env and rebuild.');
  ai ??= getAI(app, { backend: new GoogleAIBackend() });
  return ai;
}

// Models are created lazily, on the first click, because the SDK wants
// getGenerativeModel() for on-device modes to run after a user interaction.
const models = {};

function detectorModel() {
  return (models.detector ??= getGenerativeModel(getAi(), {
    mode: InferenceMode.ONLY_ON_DEVICE,
    onDeviceParams: {
      createOptions: { expectedInputs: LANG, expectedOutputs: LANG },
      promptOptions: { responseConstraint: ENTITY_SCHEMA },
    },
  }));
}

function privateModel() {
  return (models.private ??= getGenerativeModel(getAi(), {
    mode: InferenceMode.ONLY_ON_DEVICE,
    onDeviceParams: { createOptions: { expectedInputs: LANG, expectedOutputs: LANG } },
  }));
}

// Auto = the hybrid route: Gemini Nano when it's ready on this device, and the
// Firebase AI Logic SDK falls back to Gemini in the cloud when it isn't.
function autoModel() {
  return (models.auto ??= getGenerativeModel(getAi(), {
    mode: InferenceMode.PREFER_ON_DEVICE,
    onDeviceParams: { createOptions: { expectedInputs: LANG, expectedOutputs: LANG } },
    inCloudParams: { ...(cloudModel ? { model: cloudModel } : {}), temperature: 0.4 },
  }));
}

function deepModel() {
  return (models.deep ??= getGenerativeModel(getAi(), {
    mode: InferenceMode.ONLY_IN_CLOUD,
    inCloudParams: { ...(cloudModel ? { model: cloudModel } : {}), temperature: 0.4 },
  }));
}

const ENTITY_SCHEMA = {
  type: 'object',
  properties: {
    entities: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          type: { type: 'string', enum: NANO_TYPES },
        },
        required: ['text', 'type'],
      },
    },
  },
  required: ['entities'],
};

/**
 * Chrome's own report on Gemini Nano: 'available', 'downloadable', 'downloading',
 * 'unavailable', or 'unsupported' when this Chrome has no Prompt API at all.
 * Status display only; inference itself goes through Firebase AI Logic below.
 */
export async function onDeviceAvailability() {
  if (typeof globalThis.LanguageModel === 'undefined') return 'unsupported';
  try {
    return await globalThis.LanguageModel.availability({
      expectedInputs: LANG,
      expectedOutputs: LANG,
    });
  } catch {
    return 'unavailable';
  }
}

/**
 * Make sure Gemini Nano is downloaded and loaded. Call from a click handler:
 * Chrome only allows the first download after a user gesture.
 */
export async function prepareOnDevice(onProgress) {
  if (typeof globalThis.LanguageModel === 'undefined') {
    throw new Error('This Chrome has no on-device AI (Prompt API). Use desktop Chrome 139 or newer.');
  }
  await detectorModel().initializeDeviceModel(onProgress);
}

const DETECT_PROMPT = `You find personal information in a text so it can be hidden before the text is shared.
List every item of these kinds:
- PERSON: names of people (full names, first names, surnames)
- ADDRESS: street or postal addresses, including flat, building, area, city and PIN code
- ORG: names of companies, banks, hospitals, schools and other organisations
- DOB: dates of birth
- ID: government, customer, policy, employee or other ID numbers
- ACCOUNT: bank account or card numbers
- OTHER: any other detail that identifies a specific person
Copy each item exactly as it is written in the text, character for character.
Do not list job titles, generic words, amounts, or ordinary dates.
If there is nothing to hide, return an empty list.

Text:
"""
{TEXT}
"""`;

/** Split long text on paragraph breaks so each chunk fits Gemini Nano's context. */
export function chunkText(text, max = 3000) {
  const chunks = [];
  let current = '';
  for (const para of text.split(/(\n\s*\n)/)) {
    if (current.length + para.length > max && current) {
      chunks.push(current);
      current = '';
    }
    if (para.length > max) {
      for (let i = 0; i < para.length; i += max) chunks.push(para.slice(i, i + max));
    } else {
      current += para;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

/**
 * Ask Gemini Nano (on-device only) for the personal details in `text`.
 * Returns [{ text, type }]. Runs with ONLY_ON_DEVICE, so if Nano is unavailable
 * this throws instead of sending the raw text to the cloud.
 */
export async function detectEntities(text) {
  const model = detectorModel();
  const entities = [];
  for (const chunk of chunkText(text)) {
    const result = await model.generateContent(DETECT_PROMPT.replace('{TEXT}', chunk));
    const raw = result.response.text();
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.entities)) entities.push(...parsed.entities);
    } catch {
      console.warn('Veil: Gemini Nano returned non-JSON output, ignoring this chunk.', raw);
    }
  }
  return entities;
}

export function buildTaskPrompt(task, redactedDoc) {
  return `You are helping with a document in which personal details were replaced by placeholders such as [PERSON_1] or [PHONE_2].
Treat each placeholder as the real value it stands for. Whenever you mention one, write the placeholder exactly as it appears, including the square brackets. Never guess or invent the hidden values.

Task: ${task}

Document:
"""
${redactedDoc}
"""`;
}

/**
 * Run the user's task on the redacted prompt.
 * route: 'private' (Gemini Nano on-device) or 'deep' (Gemini in the cloud).
 * onText(fullTextSoFar) is called as the answer streams in.
 * Resolves to { text, source } where source is 'on_device' or 'in_cloud'.
 */
export async function runTask(route, prompt, onText) {
  const model = { private: privateModel, auto: autoModel, deep: deepModel }[route]();
  const result = await model.generateContentStream(prompt);
  let text = '';
  for await (const chunk of result.stream) {
    text += chunk.text();
    onText?.(text);
  }
  const response = await result.response;
  const source = String(response.inferenceSource || (route === 'private' ? 'on_device' : 'in_cloud')).toLowerCase();
  return { text, source };
}

export { planRoute, ON_DEVICE_CHAR_BUDGET } from './routing.js';

/** Turn SDK errors into something a person can act on. */
export function explainError(err) {
  const msg = String(err?.message || err);
  if (/app[- ]?check|attestation|401|403.*token/i.test(msg)) {
    return 'Firebase rejected the App Check token. Register the debug token from the DevTools console in Firebase console > App Check > Apps > Manage debug tokens, then try again.';
  }
  if (/Local LanguageModel|LanguageModel API|on-device|Prompt API|unsupported browser/i.test(msg)) {
    return `On-device AI is not ready (${msg}). Use desktop Chrome 139+, turn on "On-device AI" in chrome://settings/ai if you see it, keep about 22 GB of disk free, then try again.`;
  }
  if (/api[- ]not[- ]enabled|firebasevertexai|generativelanguage.*(disabled|not been used)/i.test(msg)) {
    return 'Firebase AI Logic is not enabled for this project yet. In the Firebase console open AI Logic > Get started and choose the Gemini Developer API.';
  }
  if (/quota|429|resource[_ ]exhausted/i.test(msg)) {
    return 'The cloud model is rate limited right now. Wait a minute and try again, or use Private.';
  }
  if (/Failed to fetch|NetworkError|offline/i.test(msg)) {
    return 'Could not reach Firebase. Check your internet connection, or use Private, which runs on this device.';
  }
  return msg;
}
