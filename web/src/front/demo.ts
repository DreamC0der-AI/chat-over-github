/**
 * The animated scene on the front page: Alice writes, you type an answer and send it, a locked
 * parcel flies to GitHub, and the chat's repo gains a commit that only shows ciphertext. It runs on
 * its own clock (requestAnimationFrame), so the pause button and leaving the screen stop it
 * mid-step. With reduced motion it never starts and the scene shows its end state.
 */
const TOTAL = 13000;

export function startDemo(): { restart(): void } {
  const stage = document.getElementById('f-stage');
  const noop = { restart() {} };
  if (!stage || matchMedia('(prefers-reduced-motion: reduce)').matches) return noop;

  const $ = <T extends Element>(s: string) => stage.querySelector(s) as T;
  const scene = $<HTMLElement>('.f-scene');
  const typing = $<HTMLElement>('.f-typing');
  const text = $<HTMLElement>('.f-compose-text');
  const send = $<HTMLElement>('.f-send');
  const fly = $<HTMLElement>('.f-fly');
  const list = $<HTMLElement>('.f-commits');
  const gh = $<HTMLElement>('.f-dock-app.gh');
  const pause = document.getElementById('f-pause')!;
  const step = (n: number) => stage.querySelectorAll<HTMLElement>(`[data-step="${n}"]`);
  const show = (n: number) => step(n).forEach((e) => e.classList.add('shown'));
  const reply = () => $<HTMLElement>('.f-msg[data-step="2"]').textContent ?? '';

  type Ev = { at: number; run: () => void };
  let events: Ev[] = [];
  function plan() {
    const chars = Array.from(reply());
    const typeFrom = 2800, typeFor = 2000;
    events = [
      { at: 0, run: reset },
      { at: 600, run: () => typing.classList.add('shown') },
      { at: 1800, run: () => { typing.classList.remove('shown'); show(1); } },
      ...chars.map((_, i) => ({ at: typeFrom + (i * typeFor) / chars.length, run: () => typed(chars.slice(0, i + 1).join('')) })),
      { at: 5100, run: () => send.classList.add('press') },
      { at: 5250, run: () => { send.classList.remove('press', 'ready'); typed(''); step(2)[1]?.classList.add('shown'); } },
      { at: 5850, run: () => { step(2)[0]?.classList.add('shown'); bounce(); } },
      { at: 7000, run: () => typing.classList.add('shown') },
      { at: 8400, run: () => { typing.classList.remove('shown'); show(3); } },
    ].sort((a, b) => a.at - b.at);
  }
  function typed(s: string) {
    text.replaceChildren();
    if (s) {
      const span = document.createElement('span');
      span.textContent = s;
      text.append(span);
      send.classList.add('ready');
    }
  }
  function bounce() {
    gh.classList.remove('bounce');
    void gh.offsetWidth;
    gh.classList.add('bounce');
  }
  function reset() {
    stage!.querySelectorAll('.shown').forEach((e) => e.classList.remove('shown'));
    typed('');
    send.classList.remove('ready', 'press');
    scene.classList.remove('reset');
    void scene.offsetWidth;
    scene.classList.add('reset');
  }
  // The parcel: from the send button to the top of the commit list, on a little arc.
  function flyAt(t: number) {
    const p = (t - 5250) / 600;
    if (p < 0 || p > 1) { fly.style.opacity = '0'; return; }
    const s = stage!.getBoundingClientRect(), a = send.getBoundingClientRect(), b = list.getBoundingClientRect();
    const x0 = a.left + a.width / 2 - s.left, y0 = a.top + a.height / 2 - s.top;
    const x1 = b.left + Math.min(b.width / 2, 120) - s.left, y1 = b.top + 18 - s.top;
    const e = p < .5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
    const x = x0 + (x1 - x0) * e, y = y0 + (y1 - y0) * e - Math.sin(Math.PI * p) * 80;
    fly.style.opacity = p > .9 ? String((1 - p) * 10) : '1';
    fly.style.transform = `translate(${x}px, ${y}px) scale(${1 - .3 * p})`;
  }

  let t = 0, next = 0, last = 0, onScreen = true, paused = false;
  function frame(now: number) {
    const dt = last ? Math.min(now - last, 100) : 0;
    last = now;
    if (onScreen && !paused && !document.hidden) {
      t += dt;
      if (t >= TOTAL) { t -= TOTAL; next = 0; }
      while (next < events.length && events[next].at <= t) events[next++].run();
      flyAt(t);
    }
    requestAnimationFrame(frame);
  }

  new IntersectionObserver(([e]) => { onScreen = !!e?.isIntersecting; }).observe(stage);
  pause.addEventListener('click', () => {
    paused = !paused;
    stage.classList.toggle('paused', paused);
    pause.setAttribute('aria-pressed', String(paused));
  });
  pause.setAttribute('aria-pressed', 'false');
  stage.classList.add('playing');
  plan();
  requestAnimationFrame(frame);
  return {
    restart() { plan(); t = 0; next = 0; },
  };
}
