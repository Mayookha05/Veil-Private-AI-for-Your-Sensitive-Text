// Firebase app + App Check setup.
//
// Values come from .env at build time (see .env.example). App Check is required
// for Firebase AI Logic. A Chrome extension can't load reCAPTCHA, so Veil uses
// App Check debug mode: the SDK sends a debug token that you register in the
// Firebase console (App Check > Apps > Manage debug tokens).
import { initializeApp } from 'firebase/app';
import { initializeAppCheck, CustomProvider, ReCaptchaEnterpriseProvider } from 'firebase/app-check';

const env = import.meta.env;

export const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  appId: env.VITE_FIREBASE_APP_ID,
};

/** Names of .env keys that are still empty. The UI shows these as a setup error. */
export const missingConfig = Object.entries({
  VITE_FIREBASE_API_KEY: firebaseConfig.apiKey,
  VITE_FIREBASE_PROJECT_ID: firebaseConfig.projectId,
  VITE_FIREBASE_APP_ID: firebaseConfig.appId,
})
  .filter(([, v]) => !v)
  .map(([k]) => k);

/** True inside the Chrome extension; false for the hosted web app (npm run build:web). */
export const isExtension = location.protocol === 'chrome-extension:';

// Hosted web app: Chrome's Prompt API on normal web pages needs an origin trial
// token. Extensions don't. Without a token the web app still works: Auto falls
// back to the cloud and redaction uses patterns only.
if (!isExtension && env.VITE_PROMPT_API_ORIGIN_TRIAL) {
  const meta = document.createElement('meta');
  meta.httpEquiv = 'origin-trial';
  meta.content = env.VITE_PROMPT_API_ORIGIN_TRIAL;
  document.head.append(meta);
}

// The hosted web app can use real App Check attestation with reCAPTCHA Enterprise,
// so judges and visitors need no debug token. The extension can't load reCAPTCHA.
const recaptchaKey = !isExtension && env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY;

// Must be set before initializeAppCheck(). `true` makes the SDK create a token,
// save it in this extension's IndexedDB, and print it to the DevTools console as
// "Firebase App Check debug token: ...". A string uses that exact token instead.
if (!recaptchaKey) self.FIREBASE_APPCHECK_DEBUG_TOKEN = env.VITE_APPCHECK_DEBUG_TOKEN || true;

export const app = missingConfig.length ? null : initializeApp(firebaseConfig);

export const appCheck = app
  ? initializeAppCheck(app, {
      // In debug mode the SDK never calls the CustomProvider; the debug token is used instead.
      provider: recaptchaKey
        ? new ReCaptchaEnterpriseProvider(recaptchaKey)
        : new CustomProvider({
            getToken: () =>
              Promise.reject(new Error('Veil only supports App Check debug tokens in this build.')),
          }),
      isTokenAutoRefreshEnabled: true,
    })
  : null;
