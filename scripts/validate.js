import { readFileSync, existsSync } from 'node:fs';

const requiredFiles = [
  'public/index.html',
  'public/styles.css',
  'public/app.js',
  'public/sw.js',
  'public/manifest.webmanifest',
  'public/assets/icons/apple-touch-icon.png',
  'public/assets/icons/icon-192.png',
  'public/assets/icons/icon-512.png',
  'public/assets/icons/icon-maskable-512.png',
  'worker.js'
];

const missing = requiredFiles.filter((file) => !existsSync(file));
if (missing.length) {
  console.error(`Missing required files: ${missing.join(', ')}`);
  process.exit(1);
}

const html = readFileSync('public/index.html', 'utf8');
const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));
const worker = readFileSync('worker.js', 'utf8');
const client = readFileSync('public/app.js', 'utf8');
const wrangler = readFileSync('wrangler.toml', 'utf8');

const checks = [
  ['apple touch icon', html.includes('apple-touch-icon')],
  ['standalone display', manifest.display === 'standalone'],
  ['service worker registration', client.includes('serviceWorker')],
  ['server-side Gemini secret', worker.includes('context.env.GEMINI_API_KEY')],
  ['private AI access token', worker.includes('env.ACCESS_TOKEN') && client.includes('X-Lab-Access-Token')],
  ['photo intake UI', html.includes('bottlePhotoInput') && html.includes('capture="environment"')],
  ['secure bottle vision endpoint', worker.includes('/api/analyze-bottle') && client.includes('/api/analyze-bottle')],
  ['quota handling', worker.includes('status === 429')],
  ['hard daily quota counter', worker.includes('class UsageQuota') && wrangler.includes('new_sqlite_classes') && wrangler.includes('USAGE_QUOTA')],
  ['batch bottle scan UI', html.includes('batchCameraInput') && html.includes('batchReviewList') && client.includes('confirmBatchItem')],
  ['auto-analyze bottle photo', client.includes('await analyzeBottlePhoto()')],
  ['activity history UI', html.includes('historyTimeline') && html.includes('historySearch') && client.includes('renderHistory')],
  ['history backup support', client.includes('normalizeHistory') && client.includes('addHistory')],
  ['readable history export', html.includes('exportHistoryBtn') && client.includes('exportHistory')],
  ['local fallback engine', client.includes('localRecommendations')],
  ['export support', client.includes('exportData')],
  ['import support', client.includes('importData')],
  ['no Gemini key in client', !client.includes('GEMINI_API_KEY')]
];

const failed = checks.filter(([, passed]) => !passed);
if (failed.length) {
  console.error(`Validation failed: ${failed.map(([name]) => name).join(', ')}`);
  process.exit(1);
}

console.log('THE LAB validation passed.');
