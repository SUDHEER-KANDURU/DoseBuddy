// Generate public README images from the current frontend with invented demo content.
// The preview omits all application scripts, so it cannot sign in or fetch health data.
import { readFile, writeFile, mkdir, unlink, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const frontend = join(root, 'DoseBuddy_frontend');
const preview = join(frontend, '.readme-screenshot-preview.html');
const output = join(root, 'Screenshots');
const browser = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const screens = [
  ['login', 'login.png'],
  ['dashboard', 'dashboard.png'],
  ['add-medicine', 'add-medicine.png'],
  ['analytics', 'analytics.png'],
  ['history', 'history.png'],
  ['bmi', 'bmi.png'],
  ['vitals', 'vitals.png'],
  ['hospitals', 'hospitals.png'],
  ['assistant', 'assistant.png'],
  ['water', 'water.png'],
  ['streaks', 'streaks.png'],
  ['notifications', 'notifications.png'],
];
const selectedScreens = process.argv[2] ? screens.filter(([name]) => name === process.argv[2]) : screens;
if (selectedScreens.length === 0) throw new Error('Unknown screenshot name');

const demo = String.raw`
(() => {
  const key = new URLSearchParams(location.search).get('screen') || 'dashboard';
  const $ = (id) => document.getElementById(id);
  const set = (id, value) => { const el = $(id); if (el) el.textContent = value; };
  document.body.classList.toggle('dark-mode', key !== 'login');
  if (key === 'login') return;
  $('auth-view')?.classList.remove('active');
  const shell = $('app-shell');
  if (shell) shell.style.display = '';
  set('nav-user-avatar', 'D');
  const views = {
    'add-medicine': 'add-medicine-view', analytics: 'reports-view', history: 'history-view',
    bmi: 'bmi-view', vitals: 'vitals-view', hospitals: 'resources-view', assistant: 'ai-view',
  };
  const view = views[key] || 'dashboard-view';
  document.body.classList.toggle('view-ai', key === 'assistant');
  document.querySelectorAll('.app-view').forEach((el) => el.classList.toggle('active', el.id === view));
  document.querySelectorAll('.sidebar [data-view]').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  set('greeting-text', 'Good Morning, DEMO');
  set('dashboard-date', 'Monday, 11 January 2027');
  set('today-stats', 'Today: 2 doses · 1 taken · 0 missed · 1 pending');
  set('totalDoses', '1'); set('takenDoses', '1'); set('pendingDoses', '1'); set('adherence', '100%');
  const schedule = $('schedule-body');
  if (schedule) schedule.innerHTML = '<tr><td>08:00</td><td>Sample tablet</td><td>10 mg</td><td>After breakfast</td><td><span class="status-badge status-taken">Taken</span></td><td><button class="action-btn action-btn-disabled" disabled>Taken</button></td></tr><tr><td>20:00</td><td>Sample tablet</td><td>10 mg</td><td>After dinner</td><td><span class="status-badge status-pending">Upcoming</span></td><td><button class="action-btn action-btn-take">Mark taken</button></td></tr>';
  const history = $('history-body');
  if (history) history.innerHTML = '<tr><td>11 Jan 2027</td><td>08:00</td><td>Sample tablet</td><td>10 mg</td><td><span class="status-badge status-taken">Taken</span></td></tr><tr><td>10 Jan 2027</td><td>20:00</td><td>Sample tablet</td><td>10 mg</td><td><span class="status-badge status-taken">Taken</span></td></tr><tr><td>10 Jan 2027</td><td>08:00</td><td>Sample tablet</td><td>10 mg</td><td><span class="status-badge status-missed">Missed</span></td></tr>';
  set('hist-taken-count', '2'); set('hist-pending-count', '1'); set('hist-missed-count', '1'); set('hist-adherence-pct', '67%');
  set('water-total', '1,250 ml'); set('water-goal', '2,000 ml'); set('water-glass-percent', '63%');
  set('water-reminder-badge', 'Reminders on'); set('water-status', 'Your water log is up to date.');
  set('water-goal-source', 'Demo daily goal'); set('water-progress-text', '63% of your daily goal');
  set('water-remaining', '750 ml to go');
  const waterBody = document.querySelector('.water-body'); if (waterBody) waterBody.setAttribute('aria-busy', 'false');
  const waterFill = $('water-fill'); if (waterFill) waterFill.style.height = '63%';
  const waterBar = $('water-progress-fill'); if (waterBar) waterBar.style.width = '63%';
  set('streak-current', '4'); set('streak-longest', '7');
  set('streak-sub-text', 'Keep going to reach your next milestone');
  set('streak-week-count', '4/7 perfect days');
  if ($('streak-retry')) $('streak-retry').style.display = 'none';
  document.querySelectorAll('#streak-dots-row .streak-dot').forEach((dot, i) => {
    if (i < 4) { dot.style.background = '#13b8b6'; dot.style.borderColor = '#13b8b6'; }
  });
  for (const [id, pct] of [['3day', '100%'], ['7day', '57%'], ['30day', '13%'], ['week', '57%']]) {
    set('ms-' + id + '-pct', pct);
    const bar = $('ms-' + id + '-bar'); if (bar) bar.style.width = pct;
  }
  const badges = $('badges-grid');
  if (badges) badges.innerHTML = '<div class="badge-item"><span>★</span><strong>First Perfect Day</strong></div><div class="badge-item"><span>✦</span><strong>3-Day Streak</strong></div>';
  set('badges-unlocked-count', '2 badges earned');
  if (key === 'assistant') {
    const messages = $('ai-chat-messages');
    if (messages) messages.innerHTML = '<div style="display:flex;justify-content:flex-end;margin:20px 0"><div style="background:#008f91;color:white;border-radius:18px;padding:18px;max-width:72%">How can I keep track of my daily routine?</div></div><div style="display:flex;margin:20px 0"><div style="background:#242424;color:#eee;border-radius:18px;padding:18px;max-width:75%">Add your medicine schedule, mark doses when taken, and review your history and water intake on the dashboard.</div></div>';
  }
  if (key === 'hospitals') set('hospital-status', 'Search for hospitals near a place or use your current location.');
  if (key === 'notifications') {
    $('modal-notif')?.classList.add('modal-open');
    document.querySelector('.modal-backdrop')?.classList.add('backdrop-visible');
    set('notif-perm-status-text', 'Demo preview — browser permission is not checked');
    set('notif-health-badge', 'PREVIEW');
    set('notif-health-copy', 'Delivery status requires a signed-in device.');
  }
  if (key === 'water' || key === 'streaks') {
    if (key === 'streaks') {
      for (const child of $('dashboard-view').children) {
        if (child === $('streak-panel')) break;
        child.style.display = 'none';
      }
    }
    if (key === 'water') setTimeout(() => $('water-card')?.scrollIntoView({block:'start'}), 50);
  }
})();`;

await mkdir(output, { recursive: true });
let html = await readFile(join(frontend, 'index.html'), 'utf8');
html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
html = html.replace('</body>', `<script>${demo}</script></body>`);
try {
  await writeFile(preview, html);
  for (const [screen, name] of selectedScreens) {
    const target = join(output, name);
    const url = pathToFileURL(preview).href + '?screen=' + encodeURIComponent(screen);
    const result = spawnSync(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--hide-scrollbars', '--allow-file-access-from-files', '--force-device-scale-factor=1',
      `--window-size=1440,${screen === 'streaks' ? 600 : 900}`, '--virtual-time-budget=1200', `--screenshot=${target}`, url,
    ], { encoding: 'utf8', timeout: 30000 });
    if (result.error || result.status !== 0) throw new Error(`Capture ${screen} failed: ${result.error?.message || result.stderr}`);
    const size = (await stat(target)).size;
    if (size < 10000) throw new Error(`Capture ${screen} was unexpectedly small (${size} bytes)`);
    process.stdout.write(`${name}: ${Math.round(size / 1024)} KB\n`);
  }
} finally {
  await unlink(preview).catch(() => {});
}
