import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('AUTH A-23 — Email provider abstraksiya (unit)', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.EMAIL_PROVIDER;
    delete process.env.POSTMARK_SERVER_TOKEN;
    delete process.env.SMTP_HOST;
    delete process.env.EMAIL_WEBHOOK_URL;
    delete process.env.EMAIL_WEBHOOK_SECRET;
    delete process.env.RESEND_API_KEY;
  });

  it('mock transport: hech qaerga yubormaydi, messageId qaytaradi', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const r = await sendEmail(
      { to: 'a@test.uz', subject: 'Test', html: '<p>Hi</p>' },
      { provider: 'mock', checkSuppressed: async () => false },
    );
    expect(r.ok).toBe(true);
    expect(r.provider).toBe('mock');
    expect(r.messageId).toMatch(/^mock-/);
    expect(r.attempts).toBe(1);
  });

  it('suppress qilingan emailga yuborilmaydi (review fix)', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const sendImpl = vi.fn(async () => ({ messageId: 'm1' }));
    const r = await sendEmail(
      { to: 'bounce@test.uz', subject: 'S', html: '<p>Hi</p>' },
      { provider: 'mock', sendImpl, checkSuppressed: async () => true },
    );
    expect(r.ok).toBe(false);
    expect(r.suppressed).toBe(true);
    expect(r.error).toBe('suppressed');
    expect(sendImpl).not.toHaveBeenCalled(); // transport'ga UMUMAN chiqmaydi
  });

  it('sendImpl (test mock) chaqiriladi va xabar to`g`ri keladi', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const sendImpl = vi.fn(async (msg) => ({ messageId: 'm1' }));
    await sendEmail(
      { to: 'a@test.uz', subject: 'S', html: '<b>Hi</b>', tag: 'verify' },
      { provider: 'mock', sendImpl, checkSuppressed: async () => false },
    );
    expect(sendImpl).toHaveBeenCalledTimes(1);
    const msg = sendImpl.mock.calls[0][0];
    expect(msg.to).toBe('a@test.uz');
    expect(msg.tag).toBe('verify');
    expect(msg.text).toContain('Hi'); // plain-text avtomatik stripHtml
  });

  it('retry: 2 ta muvaffaqiyatsiz urinishdan keyin 3-chida muvaffaqiyat', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    let calls = 0;
    const sendImpl = vi.fn(async () => {
      calls++;
      if (calls < 3) throw new Error('network');
      return { messageId: 'm-final' };
    });
    const r = await sendEmail(
      { to: 'a@test.uz', subject: 'S', html: '<p>Hi</p>' },
      { provider: 'mock', sendImpl, checkSuppressed: async () => false },
    );
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(3);
    expect(r.messageId).toBe('m-final');
  });

  it('retry: barcha 3 urinish muvaffaqiyatsiz → ok=false', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const sendImpl = vi.fn(async () => {
      throw new Error('always down');
    });
    const r = await sendEmail(
      { to: 'a@test.uz', subject: 'S', html: '<p>Hi</p>' },
      { provider: 'mock', sendImpl, checkSuppressed: async () => false },
    );
    expect(r.ok).toBe(false);
    expect(r.error).toBe('always down');
    expect(r.attempts).toBe(3);
  });

  it('yaroqsiz xabar → error, retry qilmaydi', async () => {
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const r = await sendEmail({ to: '', subject: '', html: '' });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('invalid-message'); // suppression tekshiruvidan OLDIN (tez rad)
  });

  it('postmark provider: HTTP POST API`ga, token header bilan', async () => {
    process.env.POSTMARK_SERVER_TOKEN = 'test-token';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ MessageID: 'pm-123' }),
    }));
    globalThis.fetch = fetchMock;

    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const r = await sendEmail(
      { to: 'a@test.uz', subject: 'S', html: '<p>Hi</p>', tag: 'reset' },
      { provider: 'postmark', checkSuppressed: async () => false },
    );
    expect(r.ok).toBe(true);
    expect(r.messageId).toBe('pm-123');
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('api.postmarkapp.com');
    expect(opts.headers['X-Postmark-Server-Token']).toBe('test-token');
    const body = JSON.parse(opts.body);
    expect(body.MessageStream).toBe('outbound');
  });

  it('Resend provayderi API kaliti bilan xat yuboradi (mock fetch)', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_key_123';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'resend-msg-42' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { sendEmail } = await import('../../src/modules/email/provider.js');
    const res = await sendEmail({
      from: 'Deborah <no-reply@deborah.uz>',
      to: 'jackbrighdey@gmail.com',
      subject: 'Sinov xati',
      html: '<p>Salom</p>',
      text: 'Salom',
    }, { provider: 'resend', checkSuppressed: async () => false });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('resend');
    expect(res.messageId).toBe('resend-msg-42');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers.Authorization).toBe('Bearer re_test_key_123');
    const body = JSON.parse(init.body);
    expect(body.to).toEqual(['jackbrighdey@gmail.com']);
  });

  it('Webhook (Google Apps Script) secret body va ok=false ni tekshiradi (mock fetch)', async () => {
    process.env.EMAIL_PROVIDER = 'webhook';
    process.env.EMAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test/exec';
    process.env.EMAIL_WEBHOOK_SECRET = 'sec-99';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, messageId: 'gas-1' }),
      })
      .mockResolvedValue({
        ok: true,
        json: async () => ({ ok: false, error: 'unauthorized' }),
      });
    vi.stubGlobal('fetch', fetchMock);
    const { sendEmail } = await import('../../src/modules/email/provider.js');

    const okRes = await sendEmail({
      from: 'Deborah <no-reply@deborah.uz>',
      to: 'jackbrighdey@gmail.com',
      subject: 'GAS sinov',
      html: '<p>Hi</p>',
      text: 'Hi',
    }, { provider: 'webhook', checkSuppressed: async () => false });
    expect(okRes.ok).toBe(true);
    expect(okRes.provider).toBe('webhook');
    expect(okRes.messageId).toBe('gas-1');
    const [, firstInit] = fetchMock.mock.calls[0];
    expect(firstInit.redirect).toBe('follow');
    expect(firstInit.headers['X-Webhook-Secret']).toBe('sec-99');
    expect(JSON.parse(firstInit.body).secret).toBe('sec-99');

    const failRes = await sendEmail({
      from: 'Deborah <no-reply@deborah.uz>',
      to: 'jackbrighdey@gmail.com',
      subject: 'GAS rad',
      html: '<p>Hi</p>',
      text: 'Hi',
    }, { provider: 'webhook', checkSuppressed: async () => false });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('webhook error: unauthorized');
  });

  it('resolveProvider: test rejimida har doim mock', async () => {
    const { resolveProvider } = await import('../../src/modules/email/provider.js');
    expect(resolveProvider({ NODE_ENV: 'test', EMAIL_PROVIDER: 'postmark' })).toBe('mock');
    expect(resolveProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'postmark' })).toBe('postmark');
    expect(resolveProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'unknown' })).toBe('mock');
  });
});

describe('AUTH A-23 — Email template`lar (4 til + spam-scan) (unit)', () => {
  it('verify template: 4 tilda render, kod mavjud, plain-text mavjud', async () => {
    const { renderVerify } = await import('../../src/modules/email/templates.js');
    for (const lang of ['uz', 'uz-cyrl', 'ru', 'en']) {
      const t = renderVerify({ code: '123456', lang });
      expect(t.subject).toContain('123456' ? 'Deborah' : 'Deborah');
      expect(t.html).toContain('123456');
      expect(t.html).toContain('</html>');
      expect(t.text).toContain('123456');
      expect(t.preheader).toBeTruthy();
    }
  });

  it('reset template: havola mavjud, token hammada bir xil', async () => {
    const { renderReset } = await import('../../src/modules/email/templates.js');
    const url = 'https://deborah.uz/user/reset?token=abc';
    const t = renderReset({ resetUrl: url, lang: 'en' });
    expect(t.html).toContain(url);
    expect(t.text).toContain(url);
  });

  it('barcha template`lar barcha tillarda render bo`ladi', async () => {
    const { renderTemplate, EMAIL_TEMPLATES } = await import('../../src/modules/email/templates.js');
    for (const name of EMAIL_TEMPLATES) {
      for (const lang of ['uz', 'uz-cyrl', 'ru', 'en']) {
        const data = name === 'verify' ? { code: '111111', lang }
          : name === 'reset' ? { resetUrl: 'https://x.uz/r?t=1', lang }
          : { username: 'user1', lang };
        const t = renderTemplate(name, data);
        expect(t.html).toContain('</html>');
        expect(t.text.length).toBeGreaterThan(10);
        expect(t.subject).toBeTruthy();
      }
    }
  });

  it('spam-trigger skaner: barcha template`lar toza (FREE/URGENT/!!!/ALL CAPS yo`q)', async () => {
    const { renderTemplate, EMAIL_TEMPLATES, scanSpamTriggers } = await import('../../src/modules/email/templates.js');
    for (const name of EMAIL_TEMPLATES) {
      for (const lang of ['uz', 'uz-cyrl', 'ru', 'en']) {
        const data = name === 'verify' ? { code: '111111', lang }
          : name === 'reset' ? { resetUrl: 'https://x.uz/r?t=1', lang }
          : { username: 'user1', lang };
        const t = renderTemplate(name, data);
        const scan = scanSpamTriggers({ subject: t.subject, html: t.html, text: t.text });
        expect(scan.ok, `${name}/${lang}: ${scan.triggers.join(',')}`).toBe(true);
      }
    }
  });

  it('noma`lum til → default (uz)', async () => {
    const { renderVerify } = await import('../../src/modules/email/templates.js');
    const t = renderVerify({ code: '123456', lang: 'fr' });
    expect(t.text).toContain('Salom');
  });

  it('esc(): foydalanuvchi kiritgan qiymatlar escapelanadi (review fix)', async () => {
    const { esc, renderWelcome } = await import('../../src/modules/email/templates.js');
    expect(esc('<script>alert(1)</script>')).not.toContain('<script>');
    expect(esc('a\r\nb')).not.toMatch(/[\r\n]/); // header injection
    // Username HTML'ga kirmaydi, lekin text versiyada newline tozalanadi
    const t = renderWelcome({ username: 'u\r\nBcc: evil@x.uz', lang: 'uz' });
    expect(t.text).not.toMatch(/[\r\n]Bcc/);
  });
});
