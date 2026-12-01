import { describe, expect, it } from 'vitest';
import { wayFromBrowser } from '../src/lib/install';

// Which install steps Settings shows when the browser makes no install offer of its own.
describe('install steps per browser', () => {
  const ua = {
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
    ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    oldMacSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Safari/605.1.15',
    macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
    firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0',
  };
  it('iPhone and iPad (any browser): Share, then Add to Home Screen', () => {
    expect(wayFromBrowser(ua.iphone, 5)).toBe('ios');
    expect(wayFromBrowser(ua.iphoneChrome, 5)).toBe('ios');
    expect(wayFromBrowser(ua.ipad, 5)).toBe('ios');
  });
  it('Safari 17+ on a Mac: File, then Add to Dock', () => {
    expect(wayFromBrowser(ua.macSafari, 0)).toBe('mac-safari');
    expect(wayFromBrowser(ua.oldMacSafari, 0)).toBe('none');
  });
  it("Chromium and Android browsers: the browser's menu", () => {
    expect(wayFromBrowser(ua.macChrome, 0)).toBe('menu');
    expect(wayFromBrowser(ua.edge, 0)).toBe('menu');
    expect(wayFromBrowser(ua.androidFirefox, 5)).toBe('menu');
  });
  it('Firefox on a computer: cannot install', () => {
    expect(wayFromBrowser(ua.firefox, 0)).toBe('none');
  });
});
