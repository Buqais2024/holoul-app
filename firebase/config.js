/* Holoul — which backend the app uses.
 *
 *   null  → the Google Apps Script backend (Code.gs), as today.
 *   { config: { ... } } → Firebase. Paste the firebaseConfig from the Firebase console
 *         (Project settings → Your apps → the web app) as `config`. It is not a secret: the security is in
 *         firestore.rules, which must be published to the project before anyone signs in.
 *
 * Local tests use the emulators instead:
 *   { config: { apiKey: 'demo-key', projectId: 'demo-holoul' }, emulator: { host: '127.0.0.1', firestore: 8080, auth: 9099 } }
 *
 * Loaded by the page and by the service worker. A value set before this file runs (tests) is kept.
 */
(function (g) {
  'use strict';
  // Project "Maintain Holoul" (maintain-holoul-12bd1), database in Dammam (me-central2), Spark plan.
  if (!('HOLOUL_FIREBASE' in g)) g.HOLOUL_FIREBASE = {
    config: {
      apiKey: 'AIzaSyDN1aVSEPze27IroC7nNUJX1wW2-_TYDBg',
      authDomain: 'maintain-holoul-12bd1.firebaseapp.com',
      projectId: 'maintain-holoul-12bd1',
      storageBucket: 'maintain-holoul-12bd1.firebasestorage.app',
      messagingSenderId: '136684253794',
      appId: '1:136684253794:web:c236177129dd87672a973b'
    }
  };
  // The page loads the Firebase SDK in firebase/fbload.js (a module, so it arrives a little later):
  // sync.js waits on this promise before its first call.
  if (g.HOLOUL_FIREBASE && typeof window !== 'undefined' && !g.HoloulFBReady) {
    g.HoloulFBReady = new Promise((resolve, reject) => { g.__holoulFB = { resolve, reject }; });
    g.HoloulFBReady.catch(() => {});
  }
})(typeof self !== 'undefined' ? self : this);
