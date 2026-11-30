# Veil

**Hide personal data before AI sees it.** Veil is a Chrome side-panel extension that uses Gemini Nano on your device to redact personal details, runs your task on-device or in the cloud through Firebase AI Logic hybrid inference, and puts your real values back in locally.

> 🎬 **Demo video:** _link coming soon_ <!-- replace with YouTube / GIF link -->

Built for the #BuildHybridAI 2026 hackathon.

![Veil architecture](architecture.png)

## What it does

People paste loan letters, insurance emails and resumes into AI chatbots every day. In India those documents carry Aadhaar numbers, PAN, phone numbers and bank details. Veil makes the safe path the easy one:

1. **Paste** a document, or load one of the fake samples in [`samples/`](samples/).
2. **Redact.** Two on-device layers find personal data:
   - **Gemini Nano** (structured JSON output) finds names, addresses, organisations, dates of birth and other IDs.
   - **Regex patterns** catch email, UPI IDs, labelled bank accounts, card numbers (Luhn checked), phone numbers, Aadhaar, PAN, IFSC and IP addresses. Remote Config can add more patterns live.

   Each value becomes a placeholder like `[PERSON_1]` or `[AADHAAR_1]`. If Nano can't run, Veil falls back to regex only, never to the cloud.
3. **Preview and fix.** Every placeholder is highlighted. Click one to unhide it, or select anything that was missed and hide it.
4. **Run** the task on the redacted text, using one of three modes (below).
5. **Restore.** Veil swaps the placeholders in the answer back to the real values, on your device, and shows a privacy receipt such as "6 personal values stayed on this device, 0 sent".

## Modes

| Mode | Where the task runs | Firebase AI Logic `InferenceMode` |
| --- | --- | --- |
| **Auto** (default) | Gemini Nano when it is ready; Gemini in the cloud when it isn't, or when the prompt is longer than about 14,000 characters. Veil shows where it ran and why, from `response.inferenceSource`. | `PREFER_ON_DEVICE` |
| **Private** | Always on-device with Gemini Nano. Nothing leaves the device. | `ONLY_ON_DEVICE` |
| **Deep** | Always in the cloud (`gemini-3.5-flash-lite` by default) for harder tasks. | `ONLY_IN_CLOUD` |

Detecting personal data always uses `ONLY_ON_DEVICE`, whatever mode you pick.

## Privacy guarantees

- **Raw text is only read on-device**, by Gemini Nano and local regex. The detector has no cloud fallback.
- **The cloud sees redacted text only.** Before any Auto or Deep run, a leak guard checks the final prompt for every hidden value. If one is still there, nothing is sent.
- **Your task is redacted too**, with the same placeholders as the document.
- **Nothing you paste is stored.** The placeholder-to-value map lives in the side panel's memory and is gone when you close it.
- **Firestore holds saved task templates only** (name, instruction, mode) under your anonymous user ID. Veil refuses to save an instruction that contains anything a pattern would redact, and the security rules reject any other field.

## Architecture

```mermaid
flowchart LR
  A[Pasted text] --> B[Redact on-device<br/>Gemini Nano + regex]
  B --> C[Preview and fix<br/>PERSON_1, PAN_1]
  C --> D{Leak guard<br/>+ route}
  D -->|Private / Auto| E[Gemini Nano<br/>on-device]
  D -->|Deep / Auto fallback<br/>redacted text only| F[Gemini in the cloud<br/>Firebase AI Logic]
  E --> G[Restore real values<br/>locally]
  F --> G
  RC[Remote Config] -.->|extra patterns, default mode, cloud model| B
```

| File | What it holds |
| --- | --- |
| [`src/ai.js`](src/ai.js) | Every AI call: `detectEntities()` (`ONLY_ON_DEVICE` + `responseConstraint`), `runTask('auto' / 'private' / 'deep')`, `prepareOnDevice()` (`initializeDeviceModel`) |
| [`src/routing.js`](src/routing.js) | Explainable Auto routing (too long for Nano → cloud) |
| [`src/redact.js`](src/redact.js) | Regex rules, placeholders, leak guard, restore. Unit tested (`npm test`) |
| [`src/firebase.js`](src/firebase.js) | Firebase app and App Check |
| [`src/services.js`](src/services.js) | Remote Config, Anonymous Auth, Firestore templates |

## Firebase features used

| Feature | How Veil uses it |
| --- | --- |
| **AI Logic, hybrid inference** | On-device redaction and the Auto / Private / Deep runs, all through `firebase/ai` |
| **Remote Config** | `extra_patterns`, `default_route` and `cloud_model`, with real-time updates (`onConfigUpdate`) |
| **App Check** | Integrated in code with a debug token, since an MV3 extension can't load reCAPTCHA. **Not enforced in the demo project.** |
| **Anonymous Auth** | Signs in at startup, via `firebase/auth/web-extension` (MV3-safe) |
| **Cloud Firestore** | Saved task templates at `users/{uid}/templates`, locked down by [`firestore.rules`](firestore.rules). Never user text. |

Remote Config, Auth and Firestore are optional at runtime. If one isn't set up, its dot in the footer turns red and redact-and-run keeps working.

## Setup

You need desktop Chrome 139+ with Gemini Nano available (about 22 GB free disk, see [Chrome's hardware requirements](https://developer.chrome.com/docs/ai/get-started)), Node.js 20+, and a Firebase project with **AI Logic → Gemini Developer API** enabled.

1. **Configure.** Register a Web app in your Firebase project, then:
   ```bash
   cp .env.example .env
   # Fill in VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN,
   # VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_APP_ID
   ```
2. **Build** to `dist/`:
   ```bash
   npm install
   npm run build
   ```
3. **Load unpacked.** Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick `dist/`. Click the Veil icon to open the side panel.
4. **App Check debug token** (only needed if you enforce App Check). Right-click the side panel → **Inspect** → **Console**, copy the `Firebase App Check debug token: …` line, and add it in Firebase console → **App Check → Apps → ⋮ → Manage debug tokens**. To keep the same token across reinstalls, set `VITE_APPCHECK_DEBUG_TOKEN` in `.env` and rebuild. Never commit a real token.
5. **Try it.** Load the **Loan letter** sample, click **Redact**, then **Run** in each mode.

Optional: enable Remote Config, Anonymous Auth and Firestore in the console, and publish `firestore.rules`, to light up the other footer dots.

## License

[Apache-2.0](LICENSE). All sample data in this repo is invented.
