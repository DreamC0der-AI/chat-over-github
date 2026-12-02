/**
 * The animated scene on the front page: your screen and Alice's, with the chat's GitHub repo
 * between them. Each message is typed and sent on one screen, flies to GitHub as a locked
 * parcel (a new commit that shows only ciphertext), and flies on to the other screen. It runs on
 * its own clock (requestAnimationFrame), so the pause button and leaving the screen stop it
 * mid-step. With reduced motion it never starts and the scene shows its end state.
 */
const TYPE = 1600, PER = 3900, START = 500, HOLD = 2600;
const TURNS = [{ n: 1, from: 'you' }, { n: 2, from: 'her' }, { n: 3, from: 'you' }, { n: 4, from: 'her' }] as const;
const TOTAL = START + TURNS.length * PER + HOLD;

export function startDemo(): { restart(): void } {
  const stage = document.getElementById('f-stage');
  const noop = { restart() {} };
  if (!stage || matchMedia('(prefers-reduced-motion: reduce)').matches) return noop;

  const $ = <T extends Element>(s: string) => stage.querySelector(s) as T;
  const scene = $<HTMLElement>('.f-scene');
  const list = $<HTMLElement>('.f-commits');
  const gh = $<HTMLElement>('.f-dock-app.gh');
  const flies = Array.from(stage.querySelectorAll<HTMLElement>('.f-fly'));
  const pause = document.getElementById('f-pause')!;
  const win = (side: string) => ({
    text: $<HTMLElement>(`.f-chat-win.${side} .f-compose-text`),
    send: $<HTMLElement>(`.f-chat-win.${side} .f-send`),
    box: $<HTMLElement>(`.f-chat-win.${side} .f-msgs`),
  });
  const sides = { you: win('you'), her: win('her') };
  const show = (sel: string) => stage.querySelectorAll(`[data-step="${sel}"]`).forEach((e) => e.classList.add('shown'));

  type Ev = { at: number; run: () => void };
  type Flight = { at: number; from: () => HTMLElement; to: () => HTMLElement; fly: HTMLElement };
  let events: Ev[] = [];
  let flights: Flight[] = [];
  function plan() {
    events = [{ at: 0, run: reset }];
    flights = [];
    TURNS.forEach(({ n, from }, i) => {
      const s = sides[from], r = sides[from === 'you' ? 'her' : 'you'];
      const t0 = START + i * PER;
      const chars = Array.from($<HTMLElement>(`.f-chat-win.${from} [data-step="${n}s"]`).textContent ?? '');
      chars.forEach((_, j) => events.push({ at: t0 + (j * TYPE) / chars.length, run: () => typed(s, chars.slice(0, j + 1).join('')) }));
      events.push({ at: t0 + TYPE + 250, run: () => s.send.classList.add('press') });
      events.push({ at: t0 + TYPE + 400, run: () => { s.send.classList.remove('press', 'ready'); typed(s, ''); show(`${n}s`); } });
      flights.push({ at: t0 + TYPE + 400, from: () => s.send, to: () => list, fly: flies[0]! });
      events.push({ at: t0 + TYPE + 1000, run: () => { show(`${n}c`); bounce(); } });
      flights.push({ at: t0 + TYPE + 1300, from: () => list, to: () => r.box, fly: flies[1]! });
      events.push({ at: t0 + TYPE + 1900, run: () => show(`${n}r`) });
    });
    events.sort((a, b) => a.at - b.at);
  }
  function typed(w: { text: HTMLElement; send: HTMLElement }, s: string) {
    w.text.replaceChildren();
    w.text.classList.remove('over');
    if (s) {
      const span = document.createElement('span');
      span.textContent = s;
      w.text.append(span);
      w.send.classList.add('ready');
      // Like a real text box: start at the left, keep the end in view once it's full.
      w.text.classList.toggle('over', span.offsetWidth > w.text.clientWidth);
    }
  }
  function bounce() {
    gh.classList.remove('bounce');
    void gh.offsetWidth;
    gh.classList.add('bounce');
  }
  function reset() {
    stage!.querySelectorAll('.shown').forEach((e) => e.classList.remove('shown'));
    for (const w of Object.values(sides)) { typed(w, ''); w.send.classList.remove('ready', 'press'); }
    scene.classList.remove('reset');
    void scene.offsetWidth;
    scene.classList.add('reset');
  }
  const centre = (el: HTMLElement, s: DOMRect, top = false) => {
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2 - s.left, top ? r.top + 18 - s.top : r.top + r.height * .75 - s.top] as const;
  };
  // Each parcel goes along a little arc and shrinks as it lands.
  function flyAt(t: number) {
    for (const f of flies) f.style.opacity = '0';
    const s = stage!.getBoundingClientRect();
    for (const f of flights) {
      const p = (t - f.at) / 600;
      if (p < 0 || p > 1) continue;
      const [x0, y0] = centre(f.from(), s, f.from() === list);
      const [x1, y1] = centre(f.to(), s, f.to() === list);
      const e = p < .5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
      const x = x0 + (x1 - x0) * e, y = y0 + (y1 - y0) * e - Math.sin(Math.PI * p) * 70;
      f.fly.style.opacity = p > .9 ? String((1 - p) * 10) : '1';
      f.fly.style.transform = `translate(${x}px, ${y}px) scale(${1 - .25 * p})`;
    }
  }

  let t = 0, next = 0, last = 0, onScreen = true, paused = false;
  function frame(now: number) {
    const dt = last ? Math.min(now - last, 100) : 0;
    last = now;
    if (onScreen && !paused && !document.hidden) {
      t += dt;
      if (t >= TOTAL) { t -= TOTAL; next = 0; }
      while (next < events.length && events[next]!.at <= t) events[next++]!.run();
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
