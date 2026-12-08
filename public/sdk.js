// PushFlow Pro client SDK v2
// Usage on any website (host sw.js at that site's root first):
//   <script src="https://YOUR-PUSHFLOW-APP.onrender.com/sdk.js"></script>
//   <button onclick="PushFlow.subscribe({ projectId: 'app_xxxx', userId: 'user123', tags: ['news'] })">
//     Enable Notifications
//   </button>
(function () {
  const script = document.currentScript;
  const SERVER = script ? new URL(script.src).origin : location.origin;
  let defaultProjectId = null;

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
  }

  function init(opts = {}) { defaultProjectId = opts.projectId || null; }

  async function subscribe(opts = {}) {
    const projectId = opts.projectId || defaultProjectId;
    if (!projectId) { alert('PushFlow: projectId is required (get it from your dashboard).'); return null; }
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert('Push notifications are not supported in this browser.');
      return null;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { alert('Notification permission denied.'); return null; }

    const reg = await navigator.serviceWorker.register(opts.swPath || '/sw.js');
    await navigator.serviceWorker.ready;
    const keyRes = await fetch(SERVER + '/api/vapid-public-key').then((r) => r.json());
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey),
      });
    }
    return fetch(SERVER + '/api/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, subscription: sub, userId: opts.userId || null, tags: opts.tags || [] }),
    }).then((r) => r.json());
  }

  async function unsubscribe(opts = {}) {
    const projectId = opts.projectId || defaultProjectId;
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && (await reg.pushManager.getSubscription());
    if (!sub) return { ok: true, removed: 0 };
    await fetch(SERVER + '/api/unsubscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, endpoint: sub.endpoint }),
    });
    await sub.unsubscribe();
    return { ok: true };
  }

  window.PushFlow = { init, subscribe, unsubscribe, server: SERVER };
})();
