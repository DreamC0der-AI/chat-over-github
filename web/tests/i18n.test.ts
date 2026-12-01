import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { browserLang, lang, setLang, t, tPreview, tr } from '../src/i18n';
import { ZH } from '../src/i18n/zh';
import { helpText } from '../src/screens/Help';
import { IDLE_CHOICES } from '../src/lib/lock';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
});
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** Every English text the screens pass to t() or tx(). */
const used = [...new Set(files(join(__dirname, '../src')).flatMap((f) =>
  [...readFileSync(f, 'utf8').matchAll(/\b(?:t|tx)\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]!.replace(/\\'/g, "'"))))];

afterEach(() => setLang('auto'));

describe('languages', () => {
  it('has Chinese for every text the screens use', () => {
    expect(used.length).toBeGreaterThan(300);
    expect(used.filter((k) => !(k in ZH))).toEqual([]);
  });

  it('has Chinese for labels kept in lists outside the screens', () => {
    // The Lock box shows these through tr(), so the check above doesn't see them.
    expect(IDLE_CHOICES.map((c) => c.label).filter((k) => !(k in ZH))).toEqual([]);
  });

  it('keeps every {value} in each translation', () => {
    expect(Object.entries(ZH).filter(([k, v]) => holes(k).join() !== holes(v).join()).map(([k]) => k)).toEqual([]);
  });

  it('follows the browser: Chinese only when it comes before English', () => {
    expect(browserLang(['zh-CN', 'en'])).toBe('zh');
    expect(browserLang(['zh-TW'])).toBe('zh');
    expect(browserLang(['en-GB', 'zh-CN'])).toBe('en');
    expect(browserLang(['fr-FR'])).toBe('en');
    expect(browserLang([])).toBe('en');
  });

  it('shows English for text that has no translation yet', () => {
    setLang('zh');
    expect(lang()).toBe('zh');
    expect(t('Start a chat')).toBe('发起聊天');
    expect(t('A brand new button')).toBe('A brand new button');
    expect(t('Waiting for {names} to accept', { names: '@bob' })).toBe('正在等待 @bob 接受');
  });

  it('translates text made by the app engine, values and all', () => {
    setLang('zh');
    expect(tr('No GitHub user named octo')).toBe('没有名为 octo 的 GitHub 用户');
    expect(tr('Sync problem: Offline. Retrying…')).toBe('同步出现问题：已离线，正在重试…');
    expect(tr('@bob joined')).toBe('@bob 已加入');
    expect(tr('You changed the group picture')).toBe('你更换了群组头像');
    // A group's own name stays as typed, even when it reads like an app word.
    expect(tr('@bob named the group “Accept”')).toBe('@bob 把群组命名为“Accept”');
    expect(tr('Something nobody translated')).toBe('Something nobody translated');
    setLang('en');
    expect(tr('No GitHub user named octo')).toBe('No GitHub user named octo');
  });

  it('leaves people’s own messages alone in previews', () => {
    setLang('zh');
    expect(tPreview('Accept')).toBe('Accept');
    expect(tPreview('Message deleted')).toBe('消息已删除');
    expect(tPreview('📷 Photo')).toBe('📷 图片');
  });

  it('has every help answer in Chinese', () => {
    const missing = helpText().flatMap((s) => [s.title, ...s.items.flatMap((i) => [i.q, ...i.a])]).filter((x) => !x.zh).map((x) => x.en);
    expect(missing).toEqual([]);
  });
});
