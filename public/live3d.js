// PushFlow Live 3D v2 — everything 3D, lag-free.
// Gyro/touch/mouse tilt with buttery rAF smoothing, scroll parallax,
// button ripple, offscreen animation pause, auto lite-mode if FPS drops.
(function () {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;

  // --- auto lite-mode: if the phone struggles, drop heavy blur ---
  (function fpsGuard() {
    let frames = 0, slow = 0, last = performance.now();
    function loop(now) {
      const dt = now - last; last = now;
      if (dt > 34 && dt < 250) slow++; // worse than ~30fps
      if (++frames < 110) requestAnimationFrame(loop);
      else if (slow > 42) document.documentElement.classList.add('lite');
    }
    requestAnimationFrame(loop);
  })();

  // --- pause animations that are off-screen (saves battery + lag) ---
  const pauseIO = new IntersectionObserver((es) => {
    es.forEach((e) => e.target.classList.toggle('anim-paused', !e.isIntersecting));
  }, { rootMargin: '120px' });
  document.querySelectorAll('.phone-scene,.feat,.grid,.auth-scene').forEach((el) => pauseIO.observe(el));

  // --- stat numbers pulse when they change (live feel) ---
  document.querySelectorAll('.num').forEach((el) => {
    new MutationObserver(() => {
      el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse');
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });

  // --- button ripple ---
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
  }, { passive: true });

  if (reduced) return;

  // --- ALL cards tilt (not just .tilt) ---
  const cards = [...document.querySelectorAll('.card, .auth-card')];
  const state = new Map(); // card -> {x,y,tx,ty,active}
  cards.forEach((card) => {
    state.set(card, { x: .5, y: .5, tx: .5, ty: .5, active: false });
    const move = (cx, cy) => {
      const r = card.getBoundingClientRect();
      const st = state.get(card);
      st.tx = clamp((cx - r.left) / r.width, 0, 1);
      st.ty = clamp((cy - r.top) / r.height, 0, 1);
      st.active = true;
    };
    card.addEventListener('pointermove', (e) => move(e.clientX, e.clientY), { passive: true });
    card.addEventListener('pointerleave', () => { const st = state.get(card); st.tx = .5; st.ty = .5; st.active = false; });
    card.addEventListener('pointerup', () => setTimeout(() => {
      const st = state.get(card); st.tx = .5; st.ty = .5; st.active = false;
    }, 300));
  });

  // --- gyroscope with smoothing ---
  const phone = document.querySelector('.phone');
  const shapes = [...document.querySelectorAll('.shape3d')];
  let gyroTarget = null, gyroNow = { gx: 0, gy: 0 };
  let baseGamma = null, baseBeta = null;
  function onGyro(e) {
    if (e.gamma === null || e.beta === null) return;
    if (baseGamma === null) { baseGamma = e.gamma; baseBeta = e.beta; }
    gyroTarget = {
      gx: clamp((e.gamma - baseGamma) / 26, -1, 1),
      gy: clamp((e.beta - baseBeta) / 26, -1, 1),
    };
  }
  if (window.DeviceOrientationEvent) {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      addEventListener('pointerdown', () => {
        DeviceOrientationEvent.requestPermission()
          .then((p) => { if (p === 'granted') addEventListener('deviceorientation', onGyro); })
          .catch(() => {});
      }, { once: true });
    } else addEventListener('deviceorientation', onGyro);
  }

  // --- scroll parallax targets ---
  const blobs = [...document.querySelectorAll('.blob')];
  let scrollYNow = 0;

  // --- one rAF loop drives everything (lag-free) ---
  function frame() {
    // cards: ease toward target
    for (const card of cards) {
      const st = state.get(card);
      const gx = gyroTarget ? gyroTarget.gx : 0;
      const gy = gyroTarget ? gyroTarget.gy : 0;
      const wantX = st.active ? st.tx : .5 + gx * .4;
      const wantY = st.active ? st.ty : .5 + gy * .4;
      st.x = lerp(st.x, wantX, .09);
      st.y = lerp(st.y, wantY, .09);
      if (Math.abs(st.x - .5) < .002 && Math.abs(st.y - .5) < .002 && !st.active && !gyroTarget) {
        if (card.style.transform) card.style.transform = '';
        continue;
      }
      const r = card.getBoundingClientRect();
      if (r.bottom < -60 || r.top > innerHeight + 60) continue; // off-screen: skip paint
      card.style.setProperty('--mx', (st.x * 100) + '%');
      card.style.setProperty('--my', (st.y * 100) + '%');
      card.style.transform =
        `perspective(950px) rotateY(${(st.x - .5) * 12}deg) rotateX(${(.5 - st.y) * 12}deg) translateY(-4px)`;
    }
    // gyro smoothing for phone + shapes
    if (gyroTarget) {
      gyroNow.gx = lerp(gyroNow.gx, gyroTarget.gx, .07);
      gyroNow.gy = lerp(gyroNow.gy, gyroTarget.gy, .07);
      if (phone) {
        phone.style.animation = 'none';
        phone.style.transform =
          `rotateY(${-12 + gyroNow.gx * 22}deg) rotateX(${5 - gyroNow.gy * 15}deg) translateY(${gyroNow.gy * -9}px)`;
      }
      shapes.forEach((sh, i) => {
        const d = (i + 1) * 9;
        sh.style.translate = `${gyroNow.gx * d}px ${gyroNow.gy * -d}px`;
      });
    }
    // scroll parallax (smoothed)
    scrollYNow = lerp(scrollYNow, scrollY, .08);
    blobs.forEach((b, i) => { b.style.translate = `0 ${scrollYNow * (0.05 + i * 0.035)}px`; });
    if (phone && !gyroTarget) {
      const p = clamp(scrollYNow / 700, 0, 1);
      if (p > 0.01) {
        phone.style.animation = 'none';
        phone.style.transform = `rotateY(${-14 + p * 22}deg) rotateX(${5 - p * 7}deg) translateY(${-p * 26}px)`;
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
