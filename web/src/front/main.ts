/**
 * The public front page (/). Plain TypeScript, no React: it should open at once. The text is in
 * index.html in English, and English is the default whatever the browser's language. It swaps in
 * Chinese when the person chose it (here or in the app: localStorage "kh.lang" is shared), and runs
 * the language button.
 */
import '../theme.css';
import './front.css';
import { ZH } from './zh';
import { startDemo } from './demo';

type Lang = 'en' | 'zh';
const KEY = 'kh.lang';

function stored(): Lang | undefined {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'en' || v === 'zh' ? v : undefined;
  } catch {
    return undefined;
  }
}


const english = new Map<Element, string>();
const englishLabels = new Map<Element, string>();
const englishTitle = document.title;

function apply(lang: Lang) {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  for (const el of document.querySelectorAll('[data-t]')) {
    if (!english.has(el)) english.set(el, el.textContent ?? '');
    const k = el.getAttribute('data-t')!;
    el.textContent = lang === 'zh' ? ZH[k] ?? english.get(el)! : english.get(el)!;
  }
  for (const el of document.querySelectorAll('[data-t-label]')) {
    if (!englishLabels.has(el)) englishLabels.set(el, el.getAttribute('aria-label') ?? '');
    const k = el.getAttribute('data-t-label')!;
    el.setAttribute('aria-label', lang === 'zh' ? ZH[k] ?? englishLabels.get(el)! : englishLabels.get(el)!);
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-t-ph]')) {
    if (!('en' in el.dataset)) el.dataset.en = el.dataset.ph ?? '';
    el.dataset.ph = lang === 'zh' ? ZH[el.dataset.tPh!] ?? el.dataset.en! : el.dataset.en!;
  }
  document.title = lang === 'zh' ? ZH.title! : englishTitle;
  const btn = document.getElementById('f-lang')!;
  btn.textContent = lang === 'zh' ? 'English' : '中文';
  btn.setAttribute('lang', lang === 'zh' ? 'en' : 'zh-CN');
}

let current: Lang = stored() ?? 'en';
apply(current);
const demo = startDemo();
document.getElementById('f-lang')!.addEventListener('click', () => {
  current = current === 'zh' ? 'en' : 'zh';
  try {
    localStorage.setItem(KEY, current);
  } catch { /* private window: this page only */ }
  apply(current);
  demo.restart();
});
// The app changed the language in another tab.
addEventListener('storage', (e) => {
  if (e.key === KEY) {
    apply((current = stored() ?? 'en'));
    demo.restart();
  }
});
