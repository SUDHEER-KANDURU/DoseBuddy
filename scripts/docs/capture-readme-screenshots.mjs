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
  ['email-verification', 'email-verification.png'],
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
  ['caregiver', 'caregiver.png'],
];
const selectedScreens = process.argv[2] ? screens.filter(([name]) => name === process.argv[2]) : screens;
if (selectedScreens.length === 0) throw new Error('Unknown screenshot name');

const demo = String.raw`
(() => {
  const key = new URLSearchParams(location.search).get('screen') || 'dashboard';
  const $ = (id) => document.getElementById(id);
  const set = (id, value) => { const el = $(id); if (el) el.textContent = value; };
  document.body.classList.toggle('dark-mode', key !== 'login');
  if (key === 'login' || key === 'email-verification') {
    if (key === 'login') {
      const google = $('google-auth-area');
      google?.removeAttribute('hidden');
      const button = $('google-signin-button');
      if (button) button.innerHTML = '<button type="button" aria-label="Continue with Google" style="display:flex;align-items:center;justify-content:center;gap:12px;width:min(360px,100%);height:42px;border:1px solid #dadce0;border-radius:22px;background:#fff;color:#202124;font:600 14px Arial,sans-serif"><span style="font-size:20px;font-weight:700;color:#4285f4">G</span>Continue with Google</button>';
    } else {
      $('login-header').style.display = 'none';
      $('login-form').style.display = 'none';
      $('otp-verify-form').style.display = 'block';
      set('otp-subtitle', 'Check your email for a 6-digit verification code.');
    }
    return;
  }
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
  if (key === 'bmi') {
    $('bmi-height-view').value = '170'; $('bmi-weight-view').value = '65';
    $('bmi-result-section-view').style.display = 'block';
    set('bmi-value-display-view', '22.5');
    $('bmi-status-badge-view').classList.add('status-normal');
    set('bmi-status-text-view', 'Healthy Weight');
    $('health-insights-content-view').innerHTML = '<div class="health-insights-results"><div class="insight-section"><h4 class="insight-section-title">About this result</h4><ul class="insight-list"><li>BMI is a screening measure based on height and weight.</li><li>Ask a qualified clinician how this fits your individual health context.</li></ul></div></div>';
  }
  if (key === 'hospitals') {
    $('hospital-query').value = 'Example City';
    set('hospital-status', '2 illustrative listings for this preview. No location request was made.');
    $('hospital-results').innerHTML = '<div class="hospital-map hospital-interactive-map" role="img" aria-label="Illustrative map placeholder" style="height:180px;display:grid;place-items:center;background:linear-gradient(135deg,#d7e8df,#b9d7d4);color:#214b4b;font-weight:700">Map preview</div><p class="hospital-map-attribution">Illustrative results; no live places provider was contacted.</p><h3>Hospital listings (2)</h3><div class="hospital-results-list"><article class="hospital-result-card"><h4>Demo Medical Center</h4><p>Example City</p><p>Hospital</p><a href="#">Get Directions</a></article><article class="hospital-result-card"><h4>Sample Community Clinic</h4><p>Example City</p><p>Clinic</p><a href="#">Get Directions</a></article></div>';
  }
  if (key === 'notifications') {
    $('modal-notif')?.classList.add('modal-open');
    document.querySelector('.modal-backdrop')?.classList.add('backdrop-visible');
    set('notif-perm-status-text', 'Demo preview — browser permission is not checked');
    set('notif-health-badge', 'DEMO');
    set('notif-health-copy', 'Example: push provider accepted a test (HTTP 201). Browser display must be checked on the device.');
    $('notif-health-action-row').style.display = 'block';
    set('notif-health-action-btn', 'Test server push on this device');
  }
  if (key === 'caregiver') {
    $('modal-care-safety')?.classList.add('modal-open');
    document.querySelector('.modal-backdrop')?.classList.add('backdrop-visible');
    $('patient-caregiver-panel')?.removeAttribute('hidden');
    set('caregiver-status', 'Demo preview — no invitation has been sent.');
    document.querySelector('[name="cg-permission"][value="viewMedicationSchedule"]').checked = true;
    document.querySelector('[name="cg-permission"][value="viewAdherenceHistory"]').checked = true;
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
