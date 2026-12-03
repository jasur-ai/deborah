import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, PORT: String(PORT), NODE_ENV: 'development' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (d) => (log += d.toString()));
srv.stderr.on('data', (d) => (log += d.toString()));

const ready = async () => {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/admin/login`, { redirect: 'manual' });
      if (r.status < 500) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
};

const BANNED = ['Claude', 'API Contracts', 'Canva', 'Google Slides', 'Deck Export', 'Quiz Deck', 'AI Grading', 'AI MLOps', 'AI Checkpoint', 'AI Provider', 'Resource Reco', 'VIP', 'Scheduler', 'Seating', 'Safe Submit', 'Paper Packets', 'Marking', 'Consideration', 'Command Center', 'Institutional', 'Reliability', 'Security Guard', 'Multilingual', 'Data Governance', 'Interventions', 'Taqdimot'];

try {
  if (!(await ready())) throw new Error('server not ready\n' + log.slice(-1500));
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`${BASE}/admin/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('#admin-username', 'admin');
  await page.fill('#admin-password', 'admin');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('domcontentloaded');

  for (const p of ['/admin/dashboard', '/admin/users', '/admin/teachers', '/admin/teacher-invites', '/admin/students', '/admin/audit', '/admin/observability', '/admin/frozen']) {
    const resp = await page.goto(`${BASE}${p}`, { waitUntil: 'domcontentloaded' });
    if (resp.status() === 404 || resp.status() === 410) {
      console.log(`${p} -> ${resp.status()} (kutilgan: yopilgan)`);
      continue;
    }
    const out = await page.evaluate((banned) => {
      const vis = [];
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      let n;
      while ((n = walk.nextNode())) {
        const el = n;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const own = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join(' ').trim();
        if (!own) continue;
        for (const w of banned) if (own.toLowerCase().includes(w.toLowerCase())) vis.push(`${w} :: "${own.slice(0, 40)}"`);
      }
      const side = document.querySelector('.admin-sidebar');
      const links = side ? [...side.querySelectorAll('a')].map((a) => a.textContent.trim()) : null;
      return { hits: [...new Set(vis)].slice(0, 8), sideVisible: side ? getComputedStyle(side).display !== 'none' : null, links };
    }, BANNED);
    console.log(`${p} -> ${resp.status()} | yashirin-bo'lim matni: ${out.hits.length} | sidebar: ${out.sideVisible === null ? 'shell' : out.sideVisible ? 'ko`rinadi' : 'yopiq'}`);
    if (out.hits.length) console.log('   ' + out.hits.join('\n   '));
    if (out.links) console.log('   menyu: ' + out.links.join(' | '));
  }
  await browser.close();
} finally {
  srv.kill();
}
