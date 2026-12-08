// PushFlow Live 3D — gyro + touch + mouse tilt, scroll parallax, button ripple.
// Works on phone and desktop; respects reduced-motion.
(function () {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // --- button ripple (tap feedback) ---
  document.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.btn3d');
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const rip = document.createElement('span');
    rip.className = 'ripple';
    rip.style.width = rip.style.height = size + 'px';
    rip.style.left = (e.clientX - r.left - size / 2) + 'px';
    rip.style.top = (e.clientY - r.top - size / 2) + 'px';
    btn.appendChild(rip);
    setTimeout(() => rip.remove(), 700);
  });

  // --- 3D tilt: mouse, finger, and phone gyroscope ---
  const cards = [...document.querySelectorAll('.tilt')];
  let gyro = null;
  function tiltCard(card, x, y, strength) {
    card.style.setProperty('--mx', (x * 100) + '%');
    card.style.setProperty('--my', (y * 100) + '%');
    card.style.transform =
      `perspective(900px) rotateY(${(x - .5) * strength}deg) rotateX(${(.5 - y) * strength}deg) translateY(-4px)`;
  }
  cards.forEach((card) => {
    const move = (clientX, clientY) => {
      const r = card.getBoundingClientRect();
      tiltCard(card, clamp((clientX - r.left) / r.width, 0, 1), clamp((clientY - r.top) / r.height, 0, 1), 11);
    };
    card.addEventListener('pointermove', (e) => move(e.clientX, e.clientY));
    card.addEventListener('pointerleave', () => { card.style.transform = ''; });
    card.addEventListener('pointerup', () => setTimeout(() => { card.style.transform = ''; }, 250));
  });

  // gyroscope: tilt the phone mockup + visible cards as you move your phone
  const phone = document.querySelector('.phone');
  let baseGamma = null, baseBeta = null;
  function onGyro(e) {
    if (e.gamma === null || e.beta === null) return;
    if (baseGamma === null) { baseGamma = e.gamma; baseBeta = e.beta; }
    const gx = clamp((e.gamma - baseGamma) / 28, -1, 1);   // left-right
    const gy = clamp((e.beta - baseBeta) / 28, -1, 1);     // front-back
    gyro = { gx, gy };
    if (phone) {
      phone.style.animation = 'none';
      phone.style.transform =
        `rotateY(${-12 + gx * 20}deg) rotateX(${5 - gy * 14}deg) translateY(${gy * -8}px)`;
    }
    // gentle tilt on cards currently on screen
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) continue;
      tiltCard(card, .5 + gx * .42, .5 + gy * .42, 8);
    }
  }
  if (window.DeviceOrientationEvent) {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      // iOS: needs a tap first
      const ask = () => DeviceOrientationEvent.requestPermission()
        .then((p) => { if (p === 'granted') addEventListener('deviceorientation', onGyro); })
        .catch(() => {});
      addEventListener('pointerdown', ask, { once: true });
    } else {
      addEventListener('deviceorientation', onGyro);
    }
  }

  // --- scroll parallax: aurora blobs + hero phone drift as you scroll ---
  const blobs = [...document.querySelectorAll('.blob')];
  let ticking = false;
  addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const y = scrollY;
      blobs.forEach((b, i) => { b.style.translate = `0 ${y * (0.05 + i * 0.035)}px`; });
      if (phone && !gyro) {
        const p = clamp(y / 700, 0, 1);
        phone.style.animation = 'none';
        phone.style.transform = `rotateY(${-14 + p * 22}deg) rotateX(${5 - p * 7}deg) translateY(${-p * 26}px)`;
      }
      ticking = false;
    });
  }, { passive: true });
})();
