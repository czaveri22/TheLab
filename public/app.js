const STORAGE_KEY = 'thelab-state-v1';
const ACCESS_TOKEN_KEY = 'thelab-access-token';
const AI_ENDPOINT = '/api/recommend';
const VISION_ENDPOINT = '/api/analyze-bottle';
const CLIENT_DAILY_AI_LIMIT = 20;
const BATCH_STORAGE_KEY = 'thelab-batch-review-v1';
const BATCH_MAX_ITEMS = 30;
const LOW_CONFIDENCE = 60;
const HISTORY_LIMIT = 500;
const ITEM_ERRORS = new Set(['invalid_image', 'too_large']);

const defaultState = {
  ingredients: [],
  preferences: {
    strength: 'balanced',
    sweetness: 3,
    bitterness: 3,
    adventure: 4,
    likes: '',
    dislikes: ''
  },
  recipes: [],
  history: [],
  experimentNotes: '',
  meta: {
    createdAt: new Date().toISOString(),
    lastExport: null,
    aiUsage: { date: quotaDayKey(), count: 0 },
    aiCache: {}
  }
};

let state = loadState();
let currentRecommendations = [];
let editingIngredientId = null;
let pendingPhoto = null;
let batchItems = [];
let batchRunning = false;
// Bumped when the queue halts or the list is discarded, so photos from an in-progress
// selection are never queued after the stop.
let batchHaltEpoch = 0;
let batchDiscardEpoch = 0;
let historyFilter = 'all';
const batchPayloads = new Map();

function deepClone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function todayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// The Worker's quota resets at midnight Pacific, so the client's AI counter does too.
function quotaDayKey() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return deepClone(defaultState);
    const parsed = JSON.parse(raw);
    return mergeState(deepClone(defaultState), parsed);
  } catch {
    return deepClone(defaultState);
  }
}

function mergeState(base, incoming) {
  const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
  for (const [key, value] of Object.entries(incoming || {})) {
    if (unsafeKeys.has(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      base[key] = mergeState(base[key], value);
    } else {
      base[key] = value;
    }
  }
  return base;
}

function historyTimestampSort(left, right) {
  return (Date.parse(right.at) || 0) - (Date.parse(left.at) || 0);
}

function historyEntry(type, title, detail = '', data = {}, at = new Date().toISOString()) {
  return {
    id: uid(),
    type: String(type || 'note').slice(0, 50),
    title: String(title || 'Untitled event').slice(0, 140),
    detail: String(detail || '').slice(0, 300),
    data: deepClone(data),
    at
  };
}

let historyEvictions = new WeakMap();

function addHistory(type, title, detail = '', data = {}) {
  if (!Array.isArray(state.history)) state.history = [];
  const entry = historyEntry(type, title, detail, data);
  state.history.unshift(entry);
  if (state.history.length > HISTORY_LIMIT) historyEvictions.set(entry, state.history.splice(HISTORY_LIMIT));
  return entry;
}

function removeHistoryEntry(entry) {
  if (!entry) return;
  const evicted = historyEvictions.get(entry) || [];
  state.history = state.history.filter((candidate) => candidate !== entry && candidate.id !== entry.id);
  if (evicted.length) {
    state.history.push(...evicted);
    historyEvictions.delete(entry);
  }
}

function inventoryHistoryDetail(ingredient) {
  return [ingredient.category || 'other', ingredient.amount, ingredient.notes].filter(Boolean).join(' · ').slice(0, 260);
}

function inventoryChangeDetail(before, after) {
  const labels = { name: 'name', category: 'category', amount: 'amount', notes: 'notes' };
  const changes = [];
  for (const [key, label] of Object.entries(labels)) {
    const oldValue = String(before?.[key] || '');
    const newValue = String(after?.[key] || '');
    if (oldValue !== newValue) changes.push(`${label}: ${oldValue || 'empty'} → ${newValue || 'empty'}`);
  }
  return (changes.join(' · ') || 'Details saved').slice(0, 280);
}

function ensureHistorySeeded() {
  if (state.meta?.historySeeded) return false;
  if (!Array.isArray(state.history)) state.history = [];
  if (!state.history.length) {
    const fallbackAt = state.meta?.createdAt || new Date().toISOString();
    const entries = [];
    for (const ingredient of state.ingredients) {
      entries.push(historyEntry(
        'inventory-added',
        `Added ${ingredient.name}`,
        inventoryHistoryDetail(ingredient),
        { ingredientId: ingredient.id },
        ingredient.createdAt || fallbackAt
      ));
    }
    for (const recipe of state.recipes) {
      entries.push(historyEntry(
        'cocktail-saved',
        `Saved ${recipe.name}`,
        recipe.tagline || recipe.ingredients?.map(ingredientText).join(' · ') || '',
        { recipeId: recipe.id, ingredients: (recipe.ingredients || []).map(ingredientText) },
        recipe.createdAt || fallbackAt
      ));
    }
    state.history = entries.sort(historyTimestampSort).slice(0, HISTORY_LIMIT);
  }
  if (state.meta) state.meta.historySeeded = true;
  return true;
}

function saveState() {
  const storageWarning = $('#storageWarning');
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    historyEvictions = new WeakMap();
    if (storageWarning) storageWarning.hidden = true;
  } catch (error) {
    if (storageWarning) storageWarning.hidden = false;
    const photoStatus = $('#photoStatus');
    if (photoStatus) photoStatus.textContent = 'Device storage is full. Remove some bottle photos or export and clear old data.';
    throw error;
  }
}

function uid() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalize(text) {
  return String(text || '').toLowerCase().trim();
}

function accessToken() {
  return localStorage.getItem(ACCESS_TOKEN_KEY) || '';
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('This photo format could not be read. Try retaking it with the iPhone camera.'));
    };
    image.src = url;
  });
}

function renderCompressedImage(image, maxDimension, quality) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  context.fillStyle = '#111';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

async function prepareBottlePhoto(file) {
  if (!file || (file.type && !file.type.startsWith('image/'))) throw new Error('Choose a bottle photo first.');
  const image = await loadImageFile(file);
  const analysisDataUrl = renderCompressedImage(image, 1000, 0.78);
  const thumbnailDataUrl = renderCompressedImage(image, 420, 0.66);
  return {
    analysisDataUrl,
    thumbnailDataUrl,
    base64: analysisDataUrl.split(',')[1],
    mimeType: 'image/jpeg'
  };
}

class AnalysisError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

function ingredientCategories() {
  return [...$('#ingredientCategory').options].map((option) => option.value);
}

function sanitizeAnalysis(analysis = {}) {
  const category = ingredientCategories().includes(analysis.category) ? analysis.category : '';
  const confidence = Math.max(0, Math.min(99, Math.round(Number(analysis.confidence) || 0)));
  return {
    name: String(analysis.name || '').slice(0, 120),
    category,
    amount: String(analysis.amount || '').slice(0, 80),
    notes: String(analysis.notes || '').slice(0, 500),
    confidence
  };
}

function trySaveState() {
  try {
    saveState();
    return true;
  } catch {
    return false;
  }
}

function aiQuotaReason() {
  resetUsageIfNeeded();
  if (state.meta.aiUsage.quotaHit) return 'The daily Gemini limit was already reached today; AI calls are paused until midnight Pacific.';
  if (state.meta.aiUsage.count >= CLIENT_DAILY_AI_LIMIT) return `Local daily AI limit reached (${CLIENT_DAILY_AI_LIMIT}).`;
  return '';
}

// One request per photo, never retried. Quota errors pause AI for the rest of the day.
async function requestBottleAnalysis(photo) {
  const blocked = aiQuotaReason();
  if (blocked) throw new AnalysisError(blocked, 'quota');

  let response;
  try {
    response = await fetch(VISION_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lab-Access-Token': accessToken()
      },
      body: JSON.stringify({ image: photo.base64, mimeType: photo.mimeType })
    });
  } catch {
    throw new AnalysisError('The bottle-analysis proxy is unreachable (offline?).', 'fatal');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = result.message || 'The bottle-analysis proxy is unavailable.';
    if (response.status === 429 || result.error === 'quota') {
      state.meta.aiUsage.quotaHit = true;
      trySaveState();
      throw new AnalysisError(message, 'quota');
    }
    throw new AnalysisError(message, ITEM_ERRORS.has(result.error) ? 'item' : 'fatal');
  }
  if (!result.cached) {
    state.meta.aiUsage.count += 1;
    trySaveState();
  }
  return { analysis: sanitizeAnalysis(result.analysis), cached: Boolean(result.cached) };
}

function setSinglePhotoLoading(loading) {
  $('#photoPreviewWrap').classList.toggle('is-loading', loading);
  $('.photo-intake').setAttribute('aria-busy', String(loading));
  $('#analyzePhotoBtn').disabled = loading || !pendingPhoto;
  $('#analyzePhotoBtn').textContent = loading ? 'Reading label…' : 'Read label again';
  $('#ingredientSubmit').disabled = loading;
}

function clearPendingPhoto(message = '') {
  pendingPhoto = null;
  const input = $('#bottlePhotoInput');
  const previewWrap = $('#photoPreviewWrap');
  const preview = $('#bottlePhotoPreview');
  input.value = '';
  preview.removeAttribute('src');
  previewWrap.hidden = true;
  setSinglePhotoLoading(false);
  $('#clearPhotoBtn').disabled = true;
  $('#photoStatus').textContent = message;
}

async function handleBottlePhotoSelection(file) {
  clearPendingPhoto();
  if (!file) return;
  $('#photoStatus').textContent = 'Compressing photo on this device…';
  try {
    const photo = await prepareBottlePhoto(file);
    pendingPhoto = photo;
    $('#bottlePhotoPreview').src = photo.analysisDataUrl;
    $('#photoPreviewWrap').hidden = false;
    $('#analyzePhotoBtn').disabled = false;
    $('#clearPhotoBtn').disabled = false;
    if (editingIngredientId) {
      $('#photoStatus').textContent = 'Photo ready. Save to attach the thumbnail, or tap Read label again to refill the fields with Gemini.';
      return;
    }
    await analyzeBottlePhoto();
  } catch (error) {
    clearPendingPhoto(error.message);
  }
}

async function analyzeBottlePhoto() {
  const photo = pendingPhoto;
  if (!photo) return;
  const status = $('#photoStatus');
  const isCurrent = () => pendingPhoto === photo;

  status.textContent = 'Reading the label through the secure Cloudflare proxy…';
  setSinglePhotoLoading(true);
  try {
    const { analysis, cached } = await requestBottleAnalysis(photo);
    if (!isCurrent()) return;
    if (analysis.name) $('#ingredientName').value = analysis.name;
    if (analysis.category) $('#ingredientCategory').value = analysis.category;
    if (analysis.amount) $('#ingredientAmount').value = analysis.amount;
    if (analysis.notes) $('#ingredientNotes').value = analysis.notes;
    const confidence = analysis.confidence;
    const lowConfidence = confidence && confidence < LOW_CONFIDENCE ? ' Low confidence: check every field.' : '';
    status.textContent = `Label details filled in${confidence ? ` with ${confidence}% confidence` : ''}${cached ? ' (cached, no quota used)' : ''} · ${state.meta.aiUsage.count}/${CLIENT_DAILY_AI_LIMIT} client AI uses today. Review before adding.${lowConfidence}`;
  } catch (error) {
    if (!isCurrent()) return;
    status.textContent = error.kind === 'quota'
      ? `${error.message} Enter this bottle manually.`
      : `${error.message} Review the photo or enter the bottle manually.`;
  } finally {
    if (isCurrent()) setSinglePhotoLoading(false);
  }
}

function setIntakeMode(mode) {
  const batch = mode === 'batch';
  $('#singleIntake').hidden = batch;
  $('#batchIntake').hidden = !batch;
  $('#singleModeBtn').classList.toggle('active', !batch);
  $('#batchModeBtn').classList.toggle('active', batch);
  $('#singleModeBtn').setAttribute('aria-pressed', String(!batch));
  $('#batchModeBtn').setAttribute('aria-pressed', String(batch));
}

const BATCH_BUSY = new Set(['compressing', 'queued', 'analyzing']);
const BATCH_FIELDS = ['id', 'status', 'name', 'category', 'amount', 'notes', 'confidence', 'thumbnail', 'message'];

function loadBatchItems() {
  try {
    const parsed = JSON.parse(localStorage.getItem(BATCH_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.id === 'string').map((item) => {
      const restored = Object.fromEntries(BATCH_FIELDS.map((key) => [key, item[key] ?? '']));
      if (typeof restored.thumbnail !== 'string' || !/^data:image\/jpeg;base64,/.test(restored.thumbnail)) restored.thumbnail = '';
      if (BATCH_BUSY.has(restored.status)) {
        restored.status = 'manual';
        restored.message = 'Not analyzed before the app closed. Enter the details manually.';
      }
      return restored;
    });
  } catch {
    return [];
  }
}

function persistBatch() {
  try {
    const drafts = batchItems.map((item) => Object.fromEntries(BATCH_FIELDS.map((key) => [key, item[key]])));
    if (drafts.length) localStorage.setItem(BATCH_STORAGE_KEY, JSON.stringify(drafts));
    else localStorage.removeItem(BATCH_STORAGE_KEY);
  } catch {
    $('#batchStatus').textContent = 'Device storage is full, so the review list is only kept until the app closes. Confirm or discard bottles soon.';
  }
}

function newBatchItem() {
  return { id: uid(), status: 'compressing', name: '', category: 'base spirit', amount: '', notes: '', confidence: 0, thumbnail: '', message: '' };
}

function markBatchManual(item, message) {
  item.status = 'manual';
  item.message = message;
  batchPayloads.delete(item.id);
}

async function enqueueBatchFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const haltEpoch = batchHaltEpoch;
  const discardEpoch = batchDiscardEpoch;
  for (const file of files) {
    if (batchDiscardEpoch !== discardEpoch) break;
    if (batchItems.length >= BATCH_MAX_ITEMS) {
      $('#batchStatus').textContent = `The review list holds up to ${BATCH_MAX_ITEMS} bottles. Confirm or discard some before scanning more.`;
      break;
    }
    const item = newBatchItem();
    batchItems.push(item);
    renderBatchItem(item);
    try {
      const photo = await prepareBottlePhoto(file);
      if (!batchItems.includes(item)) continue;
      item.thumbnail = photo.thumbnailDataUrl;
      if (batchHaltEpoch !== haltEpoch) {
        markBatchManual(item, 'Not analyzed: the scan queue stopped. Enter the details manually.');
      } else if (aiQuotaReason()) {
        markBatchManual(item, `${aiQuotaReason()} Enter the details manually.`);
      } else {
        batchPayloads.set(item.id, { base64: photo.base64, mimeType: photo.mimeType });
        item.status = 'queued';
      }
    } catch (error) {
      markBatchManual(item, `${error.message} Enter the details manually or discard.`);
    }
    persistBatch();
    renderBatchItem(item);
    processBatchQueue();
  }
}

function haltBatch(reason) {
  batchHaltEpoch += 1;
  const remaining = batchItems.filter((item) => BATCH_BUSY.has(item.status));
  remaining.forEach((item) => {
    markBatchManual(item, 'Not analyzed: the scan queue stopped. Enter the details manually.');
    renderBatchItem(item);
  });
  const analyzed = batchItems.filter((item) => item.status === 'ready').length;
  const manual = batchItems.filter((item) => item.status === 'manual').length;
  $('#batchStatus').textContent = `${reason} Scan queue stopped without retrying. ${analyzed} analyzed bottle${analyzed === 1 ? ' is' : 's are'} kept below for review; ${manual} need${manual === 1 ? 's' : ''} manual entry.`;
}

async function processBatchQueue() {
  if (batchRunning) return;
  batchRunning = true;
  try {
    let item;
    while ((item = batchItems.find((entry) => entry.status === 'queued'))) {
      const payload = batchPayloads.get(item.id);
      if (!payload) {
        markBatchManual(item, 'Photo is no longer available. Enter the details manually.');
        renderBatchItem(item);
        continue;
      }
      item.status = 'analyzing';
      renderBatchItem(item);
      renderBatchSummary();
      try {
        const { analysis, cached } = await requestBottleAnalysis(payload);
        Object.assign(item, {
          status: 'ready',
          name: analysis.name || item.name,
          category: analysis.category || item.category,
          amount: analysis.amount || item.amount,
          notes: analysis.notes || item.notes,
          confidence: analysis.confidence,
          message: cached ? 'Read from cache (no quota used).' : ''
        });
        if (!item.name) item.message = 'Gemini could not read a name. Fill it in before confirming.';
      } catch (error) {
        if (error.kind === 'item') {
          markBatchManual(item, `${error.message} Enter the details manually or discard.`);
        } else {
          markBatchManual(item, `${error.message} Enter the details manually.`);
          haltBatch(error.message);
        }
      } finally {
        batchPayloads.delete(item.id);
        if (batchItems.includes(item)) {
          persistBatch();
          renderBatchItem(item);
        }
      }
    }
  } finally {
    batchRunning = false;
    renderBatchSummary();
  }
}

function discardBatchItem(item) {
  batchItems = batchItems.filter((entry) => entry !== item);
  batchPayloads.delete(item.id);
  document.querySelector(`[data-batch-id="${item.id}"]`)?.remove();
  persistBatch();
  renderBatchSummary();
}

function confirmBatchItem(item) {
  const name = item.name.trim();
  if (!name) {
    item.message = 'Add a name before confirming.';
    renderBatchItem(item);
    document.querySelector(`[data-batch-id="${item.id}"] .batch-name`)?.focus();
    return;
  }
  const keepThumb = $('#batchKeepThumbs').checked && item.thumbnail;
  const ingredient = {
    id: uid(),
    name,
    category: ingredientCategories().includes(item.category) ? item.category : 'other',
    amount: item.amount.trim(),
    notes: item.notes.trim(),
    ...(keepThumb ? { photo: item.thumbnail } : {}),
    createdAt: new Date().toISOString()
  };
  state.ingredients.push(ingredient);
  const historyRecord = addHistory('inventory-added', `Added ${name}`, inventoryHistoryDetail(ingredient), { ingredientId: ingredient.id, source: 'batch scan' });
  if (!trySaveState()) {
    removeHistoryEntry(historyRecord);
    state.ingredients = state.ingredients.filter((entry) => entry !== ingredient);
    item.message = 'Device storage is full. Uncheck "Keep compressed thumbnails" or export and clear old data, then confirm again.';
    renderBatchItem(item);
    return;
  }
  discardBatchItem(item);
  $('#batchStatus').textContent = `Added ${name} to inventory.`;
  renderAll();
}

function batchStatusText(item) {
  switch (item.status) {
    case 'compressing': return 'Compressing on this device…';
    case 'queued': return 'Queued for label reading';
    case 'analyzing': return 'Reading label with Gemini…';
    case 'ready': return item.confidence ? `Read by Gemini · ${item.confidence}% confidence` : 'Read by Gemini';
    default: return 'Manual entry';
  }
}

function renderBatchItem(item) {
  const list = $('#batchReviewList');
  const existing = list.querySelector(`[data-batch-id="${item.id}"]`);
  if (!batchItems.includes(item)) {
    existing?.remove();
    return;
  }
  const busy = BATCH_BUSY.has(item.status);
  const element = document.createElement('article');
  element.className = `item batch-item status-${item.status}`;
  element.dataset.batchId = item.id;

  const top = document.createElement('div');
  top.className = 'batch-top';
  if (item.thumbnail) {
    const thumb = document.createElement('img');
    thumb.className = 'inventory-photo';
    thumb.src = item.thumbnail;
    thumb.alt = 'Scanned bottle thumbnail';
    top.append(thumb);
  }
  const statusWrap = document.createElement('div');
  const badge = document.createElement('span');
  const low = item.status === 'ready' && item.confidence && item.confidence < LOW_CONFIDENCE;
  badge.className = `badge${item.status === 'manual' || low ? ' warn' : ''}${busy ? ' loading' : ''}`;
  badge.textContent = batchStatusText(item);
  statusWrap.append(badge);
  const notes = [low ? 'Low confidence: check every field.' : '', item.message].filter(Boolean).join(' ');
  if (notes) {
    const message = document.createElement('p');
    message.className = 'muted small';
    message.textContent = notes;
    statusWrap.append(message);
  }
  top.append(statusWrap);

  const fields = document.createElement('div');
  fields.className = 'form-grid batch-fields';
  const name = document.createElement('input');
  name.className = 'batch-name';
  name.placeholder = 'Bottle name';
  name.setAttribute('aria-label', 'Bottle name');
  const category = $('#ingredientCategory').cloneNode(true);
  category.removeAttribute('id');
  category.setAttribute('aria-label', 'Category');
  const amount = document.createElement('input');
  amount.placeholder = 'Amount (optional)';
  amount.setAttribute('aria-label', 'Amount');
  const notesInput = document.createElement('textarea');
  notesInput.rows = 2;
  notesInput.placeholder = 'Notes';
  notesInput.setAttribute('aria-label', 'Notes');
  const row = document.createElement('div');
  row.className = 'two-col';
  row.append(category, amount);
  fields.append(name, row, notesInput);

  const bindings = [[name, 'name'], [category, 'category'], [amount, 'amount'], [notesInput, 'notes']];
  const actions = document.createElement('div');
  actions.className = 'button-row';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'primary';
  confirm.textContent = 'Confirm & add';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'ghost';
  discard.textContent = 'Discard';
  for (const [input, key] of bindings) {
    input.value = item[key] || '';
    input.disabled = busy;
    input.addEventListener('input', () => {
      item[key] = input.value;
      confirm.disabled = busy || !item.name.trim();
      persistBatch();
    });
  }
  confirm.disabled = busy || !item.name.trim();
  confirm.addEventListener('click', () => confirmBatchItem(item));
  discard.addEventListener('click', () => discardBatchItem(item));
  actions.append(confirm, discard);

  element.append(top, fields, actions);
  if (existing) existing.replaceWith(element);
  else list.append(element);
  renderBatchSummary();
}

function renderBatch() {
  $('#batchReviewList').innerHTML = '';
  batchItems.forEach(renderBatchItem);
  renderBatchSummary();
}

function renderBatchSummary() {
  const count = (status) => batchItems.filter((item) => item.status === status).length;
  const busy = batchItems.filter((item) => BATCH_BUSY.has(item.status)).length;
  const parts = [
    count('ready') && `${count('ready')} ready to confirm`,
    busy && `${busy} in queue`,
    count('manual') && `${count('manual')} need manual entry`
  ].filter(Boolean);
  $('#batchSummary').textContent = parts.length ? parts.join(' · ') : 'No bottles waiting for review.';
  $('#batchDiscardAllBtn').hidden = !batchItems.length;
  $('#batchModeBtn').textContent = batchItems.length ? `Scan multiple bottles (${batchItems.length})` : 'Scan multiple bottles';
}

function discardAllBatchItems() {
  if (!batchItems.length) return;
  if (!window.confirm(`Discard ${batchItems.length} unconfirmed bottle${batchItems.length === 1 ? '' : 's'}? Nothing will be added to inventory.`)) return;
  batchDiscardEpoch += 1;
  batchItems = [];
  batchPayloads.clear();
  persistBatch();
  renderBatch();
  $('#batchStatus').textContent = 'Review list cleared.';
}

function tokens(text) {
  return normalize(text).split(/[^a-z0-9]+/).filter((word) => word.length > 2);
}

function formatDate(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value));
}

function formatDateTime(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

function setStatus(message, tone = '') {
  const badge = $('#connectionBadge');
  badge.textContent = message;
  badge.className = `badge ${tone}`.trim();
}

function updateConnection() {
  setStatus(navigator.onLine ? 'online + offline-ready' : 'offline-ready', navigator.onLine ? '' : 'warn');
}

function switchView(view) {
  $$('.view').forEach((el) => el.classList.toggle('active', el.id === `view-${view}`));
  $$('.tab').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function categoryOf(ingredient) {
  return ingredient.category || 'other';
}

function ingredientLabel(ingredient) {
  return `${ingredient.name}${ingredient.amount ? ` (${ingredient.amount})` : ''}`;
}

function renderAll() {
  renderStats();
  renderInventory();
  renderHistory();
  renderRecipes();
  renderPreferences();
  renderHomeSuggestions();
  $('#experimentNotes').value = state.experimentNotes || '';
  $('#backupStatus').textContent = state.meta.lastExport ? `Last export: ${formatDate(state.meta.lastExport)}` : 'No export recorded on this device yet.';
}

function renderStats() {
  $('#ingredientCount').textContent = state.ingredients.length;
  $('#recipeCount').textContent = state.recipes.length;
  $('#ratingCount').textContent = state.recipes.filter((recipe) => Number(recipe.rating) > 0).length;
}

function historyGroup(type) {
  return String(type || '').startsWith('inventory') ? 'inventory' : 'cocktail';
}

function historySearchText(entry) {
  return normalize([
    entry.type,
    entry.title,
    entry.detail,
    ...(Array.isArray(entry.data?.ingredients) ? entry.data.ingredients : []),
    entry.data?.notes || ''
  ].join(' '));
}

function renderHistory() {
  const list = $('#historyTimeline');
  const count = $('#historyCount');
  list.innerHTML = '';
  const query = normalize($('#historySearch').value);
  const entries = [...(Array.isArray(state.history) ? state.history : [])]
    .sort(historyTimestampSort)
    .filter((entry) => historyFilter === 'all' || historyGroup(entry.type) === historyFilter)
    .filter((entry) => !query || historySearchText(entry).includes(query));

  count.textContent = `${entries.length} event${entries.length === 1 ? '' : 's'}`;
  if (!entries.length) {
    list.innerHTML = `<div class="empty history-empty">${query || historyFilter !== 'all' ? 'No matching history yet.' : 'History will appear here as you scan bottles, generate cocktails, save recipes, and rate experiments.'}</div>`;
    return;
  }

  for (const entry of entries.slice(0, 100)) {
    const group = historyGroup(entry.type);
    const item = document.createElement('article');
    item.className = `item history-item ${group}-kind`;
    const top = document.createElement('div');
    top.className = 'history-top';
    const body = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = entry.title;
    const type = document.createElement('div');
    type.className = 'item-meta';
    type.textContent = entry.type.replace(/-/g, ' ');
    body.append(title, type);
    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = formatDateTime(entry.at);
    top.append(body, time);
    item.append(top);

    if (entry.detail) {
      const detail = document.createElement('p');
      detail.className = 'history-detail small';
      detail.textContent = entry.detail;
      item.append(detail);
    }
    const ingredients = Array.isArray(entry.data?.ingredients) ? entry.data.ingredients.filter(Boolean) : [];
    if (ingredients.length) {
      const ingredientLine = document.createElement('p');
      ingredientLine.className = 'muted small';
      ingredientLine.textContent = `Ingredients: ${ingredients.join(' · ')}`;
      item.append(ingredientLine);
    }
    list.append(item);
  }

  if (entries.length > 100) {
    const more = document.createElement('p');
    more.className = 'muted small history-empty';
    more.textContent = `Showing the 100 newest matching events. Search or filter to narrow ${entries.length - 100} older events.`;
    list.append(more);
  }
}

function renderInventory() {
  const list = $('#inventoryList');
  list.innerHTML = '';
  if (!state.ingredients.length) {
    list.innerHTML = '<div class="empty">Add bottles, modifiers, citrus, sweeteners, bitters, and produce. The more specific your notes, the better the recommendations.</div>';
    return;
  }

  const query = normalize($('#inventorySearch')?.value || '');
  const sorted = [...state.ingredients]
    .filter((ingredient) => !query || normalize(`${ingredient.name} ${ingredient.category} ${ingredient.amount || ''} ${ingredient.notes || ''}`).includes(query))
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  if (!sorted.length) {
    list.innerHTML = '<div class="empty">No inventory items match this search.</div>';
    return;
  }
  for (const ingredient of sorted) {
    const item = document.createElement('article');
    item.className = 'item';
    if (ingredient.photo) {
      const photo = document.createElement('img');
      photo.className = 'inventory-photo';
      photo.src = ingredient.photo;
      photo.alt = `${ingredient.name} bottle thumbnail`;
      item.append(photo);
    }
    const top = document.createElement('div');
    top.className = 'item-top';
    const body = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = ingredient.name;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${ingredient.category}${ingredient.amount ? ` · ${ingredient.amount}` : ''}`;
    body.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'item-actions';
    const edit = document.createElement('button');
    edit.className = 'ghost';
    edit.textContent = 'Edit';
    edit.addEventListener('click', () => editIngredient(ingredient.id));
    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => removeIngredient(ingredient.id));
    actions.append(edit, remove);
    top.append(body, actions);
    item.append(top);
    if (ingredient.notes) {
      const notes = document.createElement('p');
      notes.className = 'muted small';
      notes.textContent = ingredient.notes;
      item.append(notes);
    }
    list.append(item);
  }
}

function editIngredient(id) {
  const ingredient = state.ingredients.find((entry) => entry.id === id);
  if (!ingredient) return;
  editingIngredientId = id;
  clearPendingPhoto();
  $('#saveBottlePhoto').checked = true;
  $('#ingredientName').value = ingredient.name;
  $('#ingredientCategory').value = ingredient.category;
  $('#ingredientAmount').value = ingredient.amount || '';
  $('#ingredientNotes').value = ingredient.notes || '';
  $('#ingredientSubmit').textContent = 'Save ingredient';
  switchView('inventory');
  $('#ingredientName').focus();
}

function removeIngredient(id, rerender = true) {
  const index = state.ingredients.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  const [removed] = state.ingredients.splice(index, 1);
  const historyRecord = addHistory('inventory-removed', `Removed ${removed.name}`, inventoryHistoryDetail(removed), { ingredientId: removed.id });
  try {
    saveState();
  } catch (error) {
    removeHistoryEntry(historyRecord);
    state.ingredients.splice(index, 0, removed);
    throw error;
  }
  if (rerender) renderAll();
}

function renderPreferences() {
  $('#prefStrength').value = state.preferences.strength || 'balanced';
  $('#prefSweetness').value = state.preferences.sweetness || 3;
  $('#prefBitterness').value = state.preferences.bitterness || 3;
  $('#prefAdventure').value = state.preferences.adventure || 4;
  $('#prefLikes').value = state.preferences.likes || '';
  $('#prefDislikes').value = state.preferences.dislikes || '';
  updateRangeLabels();
}

function updateRangeLabels() {
  $('#sweetnessValue').textContent = $('#prefSweetness').value;
  $('#bitternessValue').textContent = $('#prefBitterness').value;
  $('#adventureValue').textContent = $('#prefAdventure').value;
}

function ingredientMemory() {
  const memory = new Map();
  for (const recipe of state.recipes) {
    const rating = Number(recipe.rating || 0);
    if (!rating) continue;
    const weight = rating >= 4 ? rating - 2 : -(4 - rating);
    for (const ingredient of recipe.ingredients || []) {
      const name = normalize(typeof ingredient === 'string' ? ingredient : ingredient.item);
      if (!name) continue;
      memory.set(name, (memory.get(name) || 0) + weight);
      for (const token of tokens(name)) memory.set(token, (memory.get(token) || 0) + weight * 0.35);
    }
  }
  return memory;
}

function candidateServedParts(candidate) {
  const parts = {
    sour: [candidate.base, candidate.modifier, candidate.acid, candidate.sweetener, candidate.accent, candidate.bitters],
    stirred: [candidate.base, candidate.modifier, candidate.sweetener, candidate.accent, candidate.bitters],
    spritz: [candidate.base, candidate.modifier, candidate.acid, candidate.accent, candidate.topper, candidate.bitters]
  }[candidate.style] || [];
  if (candidate.style === 'stirred' && Number(state.preferences.sweetness || 3) < 4) return parts.filter((part, index) => index !== 2 && Boolean(part));
  return parts.filter(Boolean);
}

function briefIntentTokens(brief) {
  const words = normalize(brief).split(/[^a-z0-9]+/).filter(Boolean);
  const negators = new Set(['avoid', 'avoiding', 'without', 'no', 'not', 'skip', 'skipping', 'minus', 'hate', 'hates', 'dislike', 'dislikes']);
  const positive = [];
  const negative = new Set();

  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (negators.has(word)) {
      if (words[index + 1]) {
        negative.add(words[index + 1]);
        index += 1;
      }
      continue;
    }
    if (word.length > 2 && !negative.has(word)) positive.push(word);
  }
  return { positive, negative: [...negative] };
}

function preferenceScore(candidate, brief = '') {
  const text = normalize(candidateServedParts(candidate).join(' '));
  const words = tokens(text);
  const memory = ingredientMemory();
  const briefIntent = briefIntentTokens(brief);
  let score = 50 + Number(state.preferences.adventure || 3) * 4;

  for (const word of words) score += memory.get(word) || 0;
  for (const like of tokens(state.preferences.likes)) if (text.includes(like)) score += 10;
  for (const dislike of tokens(state.preferences.dislikes)) if (text.includes(dislike)) score -= 32;
  for (const word of briefIntent.positive) if (text.includes(word)) score += 8;
  for (const word of briefIntent.negative) if (text.includes(word)) score -= 45;

  if (state.preferences.strength === 'low' && candidate.style === 'spritz') score += 14;
  if (state.preferences.strength === 'strong' && candidate.style === 'stirred') score += 14;
  if (state.preferences.strength === 'balanced' && candidate.style === 'sour') score += 8;
  return Math.max(1, Math.min(99, Math.round(score)));
}

function choose(list, fallback = '') {
  if (!list.length) return fallback;
  return list[Math.floor(Math.random() * list.length)];
}

function byCategory(category) {
  return state.ingredients.filter((ingredient) => categoryOf(ingredient) === category).map((ingredient) => ingredient.name);
}

function inferFlavor(text) {
  const value = normalize(text);
  if (/mezcal|smoke|peat|laphroaig/.test(value)) return 'smoke';
  if (/gin|juniper|rosemary|thyme|basil|herb/.test(value)) return 'herbal';
  if (/rum|pineapple|banana|coconut|mango|passion/.test(value)) return 'tropical';
  if (/amaro|campari|aperol|bitter|fernet|cynar/.test(value)) return 'bitter';
  if (/coffee|cacao|chocolate|vanilla/.test(value)) return 'dark';
  if (/apple|pear|grape|wine|vermouth|sherry/.test(value)) return 'orchard';
  if (/ginger|pepper|spice|cinnamon|clove/.test(value)) return 'spiced';
  return 'bright';
}

function generateName(parts) {
  const flavor = inferFlavor(parts.join(' '));
  const first = {
    smoke: ['Ember', 'Smoke Signal', 'Charred', 'Nocturne'],
    herbal: ['Greenhouse', 'Botanical', 'Garden', 'Juniper'],
    tropical: ['Monsoon', 'Sunlit', 'Latitude', 'Golden'],
    bitter: ['Scarlet', 'Bitter', 'Copper', 'Aperitivo'],
    dark: ['Velvet', 'Midnight', 'Roasted', 'Blackbird'],
    orchard: ['Orchard', 'Harvest', 'Cellar', 'Golden'],
    spiced: ['Spice Route', 'Cinder', 'Peppered', 'Amber'],
    bright: ['Glass', 'Neon', 'Meridian', 'Prism']
  }[flavor] || ['Laboratory'];
  const second = ['Artifact', 'Theorem', 'Almanac', 'Static', 'Weather', 'Experiment', 'Signal', 'Muse', 'Circuit', 'Hour'];
  return `${choose(first)} ${choose(second)}`;
}

function stockBenchRecipe() {
  return {
    id: uid(),
    name: 'Stock the Bench',
    tagline: 'Add a base spirit or fortified wine plus at least one supporting ingredient to unlock local formulation.',
    ingredients: [],
    instructions: ['Open Inventory and add what you currently have, including partial bottles. Citrus, sweeteners, bitters, sodas, herbs, and unusual bottles all increase the design space.'],
    pairing: 'The local engine creates original combinations from your actual inventory rather than reciting canonical cocktails or pretending a single bottle is a finished drink.',
    technique: 'Inventory-driven formulation',
    score: 0,
    source: 'local'
  };
}

function localRecommendations(brief = '', count = 3) {
  const bases = byCategory('base spirit');
  const liqueurs = byCategory('liqueur');
  const fortified = byCategory('fortified wine');
  const bittersweet = byCategory('bitter');
  const acids = byCategory('citrus');
  const sweeteners = byCategory('sweetener');
  const produce = byCategory('produce');
  const sodas = byCategory('soda');
  const bitters = byCategory('bitters');
  const others = byCategory('other');

  const basePool = bases.length ? bases : fortified;
  if (state.ingredients.length < 2 || !basePool.length) return [stockBenchRecipe()];

  const styles = ['sour', 'stirred', 'spritz'];
  const candidates = [];

  for (const base of basePool) {
    for (const style of styles) {
      const modifierPool = [...liqueurs, ...fortified, ...bittersweet].filter((item) => item !== base);
      const modifier = choose(modifierPool, choose(others.filter((item) => item !== base), ''));
      const acid = choose(acids, '');
      const sweetener = choose(sweeteners, '');
      const accent = choose([...produce, ...bittersweet, ...others].filter((item) => item && item !== modifier), '');
      const topper = choose(sodas, '');
      const bittering = choose(bitters, '');
      const candidate = { base, style, modifier, acid, sweetener, accent, topper, bitters: bittering };
      const styleIngredients = {
        sour: [base, modifier, acid, sweetener, accent, bittering],
        stirred: [base, modifier, sweetener, accent, bittering],
        spritz: [base, modifier, acid, accent, topper, bittering]
      }[style];
      const structurallyComplete = {
        sour: Boolean(acid && sweetener),
        stirred: Boolean(modifier || accent || (sweetener && bittering && Number(state.preferences.sweetness || 3) >= 4)),
        spritz: Boolean(topper && (modifier || acid || accent || bittering))
      }[style];
      if (structurallyComplete && new Set(styleIngredients.filter(Boolean)).size >= 2) candidates.push(candidate);
    }
  }

  if (!candidates.length) return [stockBenchRecipe()];

  const unique = new Map();
  for (const candidate of candidates) {
    const score = preferenceScore(candidate, brief);
    const key = `${candidate.base}-${candidate.style}-${candidate.modifier}-${candidate.accent}`;
    if (!unique.has(key) || unique.get(key).score < score) unique.set(key, { ...candidate, score });
  }

  return [...unique.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((candidate) => buildLocalRecipe(candidate, brief));
}

function amountOrDash(name, amount) {
  return name && amount ? { item: name, amount } : null;
}

function buildLocalRecipe(candidate, brief) {
  const parts = [candidate.base, candidate.modifier, candidate.accent].filter(Boolean);
  const strong = state.preferences.strength === 'strong';
  const low = state.preferences.strength === 'low';
  const sweetScale = Number(state.preferences.sweetness || 3);
  const bitterScale = Number(state.preferences.bitterness || 3);
  const ingredients = [];

  if (candidate.style === 'sour') {
    ingredients.push(amountOrDash(candidate.base, low ? '1 oz' : strong ? '2 1/4 oz' : '2 oz'));
    ingredients.push(amountOrDash(candidate.modifier, candidate.modifier ? '1/2 oz' : null));
    ingredients.push(amountOrDash(candidate.acid, candidate.acid ? '3/4 oz' : null));
    ingredients.push(amountOrDash(candidate.sweetener, candidate.sweetener ? sweetScale >= 4 ? '3/4 oz' : '1/2 oz' : null));
    ingredients.push(amountOrDash(candidate.accent, candidate.accent ? inferFlavor(candidate.accent) === 'herbal' ? '6–8 leaves, gently pressed' : '1/4 oz or 2 small pieces' : null));
    ingredients.push(amountOrDash(candidate.bitters, candidate.bitters ? bitterScale >= 4 ? '3 dashes' : '2 dashes' : null));
  } else if (candidate.style === 'stirred') {
    ingredients.push(amountOrDash(candidate.base, strong ? '2 1/2 oz' : '2 oz'));
    ingredients.push(amountOrDash(candidate.modifier, candidate.modifier ? '3/4 oz' : null));
    ingredients.push(amountOrDash(candidate.accent, candidate.accent ? '1/4 oz' : null));
    ingredients.push(amountOrDash(candidate.bitters, candidate.bitters ? bitterScale >= 4 ? '3 dashes' : '1 dash' : null));
    ingredients.push(amountOrDash(candidate.sweetener, candidate.sweetener && sweetScale >= 4 ? '1 barspoon' : null));
  } else {
    ingredients.push(amountOrDash(candidate.base, low ? '3/4 oz' : '1 1/2 oz'));
    ingredients.push(amountOrDash(candidate.modifier, candidate.modifier ? '1 oz' : null));
    ingredients.push(amountOrDash(candidate.acid, candidate.acid ? '1/2 oz' : null));
    ingredients.push(amountOrDash(candidate.accent, candidate.accent ? '1/4 oz or expressed peel' : null));
    ingredients.push(amountOrDash(candidate.topper, candidate.topper ? '2–3 oz' : null));
    ingredients.push(amountOrDash(candidate.bitters, candidate.bitters ? '2 dashes' : null));
  }

  const compact = ingredients.filter(Boolean);
  const styleInstructions = {
    sour: [
      'Add all ingredients to a shaker with ice.',
      'Shake hard for 10–12 seconds, then double-strain into a chilled coupe.',
      'Taste before garnishing; adjust the sweetener by 1/4 oz if the acid feels sharp.'
    ],
    stirred: [
      'Add all ingredients to a mixing glass with dense ice.',
      'Stir for 20–25 seconds until cold and slightly diluted.',
      'Strain over a large cube or into a chilled Nick & Nora glass.'
    ],
    spritz: [
      'Build over ice in a highball or wine glass, adding the topper last.',
      'Lift once with a bar spoon to integrate without losing carbonation.',
      'Garnish with a peel, herb sprig, or dehydrated wheel that echoes the accent ingredient.'
    ]
  };

  const flavor = inferFlavor(parts.join(' '));
  const flavorText = {
    smoke: 'smoky depth',
    herbal: 'herbal aromatics',
    tropical: 'tropical roundness',
    bitter: 'bitter edges',
    dark: 'dark roasted richness',
    orchard: 'orchard-fruit softness',
    spiced: 'warm spice',
    bright: 'bright lift'
  };
  const support = candidate.modifier || candidate.accent;
  const baseFlavor = flavorText[inferFlavor(candidate.base)] || 'structure';
  const supportFlavor = flavorText[inferFlavor(support)] || 'contrast';
  const why = `${candidate.base} contributes ${baseFlavor}. ${support ? `${support} adds ${supportFlavor}, creating contrast rather than simply sweetening the base` : 'The supporting ingredient keeps the profile focused'}. ${candidate.acid ? `${candidate.acid} sharpens the finish and keeps the drink from feeling heavy` : 'The texture stays lean'}${candidate.bitters ? `, while ${candidate.bitters} frames the finish with measured bitterness.` : '.'}`;
  const technique = candidate.style === 'sour' ? 'Shake and double-strain' : candidate.style === 'stirred' ? 'Stirred, low dilution' : 'Built highball / spritz';

  return {
    id: uid(),
    name: generateName(parts),
    tagline: `An original ${({ smoke: 'smoky', herbal: 'herbal', tropical: 'tropical', bitter: 'bitter', dark: 'dark', orchard: 'orchard-fruit', spiced: 'spiced', bright: 'bright' })[flavor] || flavor} ${candidate.style} built around ${candidate.base}.`,
    ingredients: compact,
    instructions: styleInstructions[candidate.style],
    pairing: why,
    technique,
    score: candidate.score,
    source: 'local',
    brief,
    createdAt: new Date().toISOString()
  };
}

function renderHomeSuggestions() {
  const container = $('#homeSuggestions');
  container.innerHTML = '';
  const recs = localRecommendations('', 2);
  recs.forEach((rec) => renderRecommendation(rec, container, { compact: true }));
}

function ingredientText(ingredient) {
  if (typeof ingredient === 'string') return ingredient;
  return `${ingredient.amount ? `${ingredient.amount} ` : ''}${ingredient.item || ingredient.name || ''}`.trim();
}

function normalizeRecipe(recipe) {
  return {
    id: recipe.id || uid(),
    name: recipe.name || 'Untitled Experiment',
    tagline: recipe.tagline || recipe.summary || '',
    ingredients: Array.isArray(recipe.ingredients) ? recipe.ingredients : [],
    instructions: Array.isArray(recipe.instructions) ? recipe.instructions : String(recipe.instructions || '').split('\n').filter(Boolean),
    pairing: recipe.pairing || recipe.flavorPairing || recipe.why || '',
    technique: recipe.technique || '',
    score: Number(recipe.score || 0),
    confidenceScore: Number(recipe.confidenceScore || 0),
    source: recipe.source || 'ai',
    rating: Number(recipe.rating || 0),
    notes: recipe.notes || '',
    createdAt: recipe.createdAt || new Date().toISOString()
  };
}

function renderRecommendation(recipeInput, container, options = {}) {
  const recipe = normalizeRecipe(recipeInput);
  currentRecommendations.push(recipe);
  const node = $('#recommendationTemplate').content.firstElementChild.cloneNode(true);
  const more = node.querySelector('.rec-more');
  if (more) more.open = !options.compact;
  node.querySelector('.rec-name').textContent = recipe.name;
  node.querySelector('.rec-tagline').textContent = recipe.tagline;
  const score = node.querySelector('.rec-score');
  score.textContent = recipe.score ? `${recipe.score}% fit` : recipe.source === 'ai' ? 'gemini' : 'local';
  if (!recipe.score) score.classList.add('warn');

  const ingredients = node.querySelector('.rec-ingredients');
  if (recipe.ingredients.length) {
    for (const ingredient of recipe.ingredients) {
      const row = document.createElement('div');
      row.className = 'rec-ingredient';
      const item = document.createElement('span');
      const amount = document.createElement('strong');
      if (typeof ingredient === 'string') {
        item.textContent = ingredient;
        amount.textContent = '';
      } else {
        item.textContent = ingredient.item || ingredient.name || '';
        amount.textContent = ingredient.amount || '';
      }
      row.append(amount, item);
      ingredients.append(row);
    }
  } else {
    ingredients.remove();
  }

  const details = node.querySelector('.rec-details');
  if (recipe.pairing) {
    const pairing = document.createElement('div');
    pairing.innerHTML = `<strong>Flavor logic:</strong> `;
    pairing.append(document.createTextNode(recipe.pairing));
    details.append(pairing);
  }
  if (recipe.technique) {
    const technique = document.createElement('div');
    technique.innerHTML = `<strong>Technique:</strong> `;
    technique.append(document.createTextNode(recipe.technique));
    details.append(technique);
  }
  if (recipe.instructions.length) {
    const listWrap = document.createElement('div');
    const label = document.createElement('strong');
    label.textContent = 'Method';
    const list = document.createElement('ol');
    for (const step of recipe.instructions) {
      const li = document.createElement('li');
      li.textContent = step;
      list.append(li);
    }
    listWrap.append(label, list);
    details.append(listWrap);
  }

  node.querySelector('.save-recipe').addEventListener('click', (event) => {
    saveRecipe(recipe);
    event.target.textContent = 'Saved';
    event.target.disabled = true;
  });
  node.querySelector('.copy-recipe').addEventListener('click', async () => {
    const text = recipeToText(recipe);
    await navigator.clipboard.writeText(text);
  });
  container.prepend(node);
}

function recipeToText(recipe) {
  return [
    recipe.name,
    recipe.tagline,
    '',
    ...recipe.ingredients.map((ingredient) => `- ${ingredientText(ingredient)}`),
    '',
    ...recipe.instructions.map((step, index) => `${index + 1}. ${step}`),
    recipe.pairing ? `\nFlavor logic: ${recipe.pairing}` : '',
    recipe.technique ? `Technique: ${recipe.technique}` : ''
  ].filter(Boolean).join('\n');
}

function saveRecipe(recipeInput) {
  const recipe = normalizeRecipe(recipeInput);
  recipe.id = uid();
  recipe.createdAt = new Date().toISOString();
  state.recipes.unshift(recipe);
  addHistory('cocktail-saved', `Saved ${recipe.name}`, recipe.tagline || 'Saved to the notebook', {
    recipeId: recipe.id,
    ingredients: recipe.ingredients.map(ingredientText)
  });
  saveState();
  renderAll();
}

function renderRecipes() {
  const list = $('#recipeList');
  list.innerHTML = '';
  if (!state.recipes.length) {
    list.innerHTML = '<div class="empty">Saved experiments will appear here with rating controls and tasting notes.</div>';
    return;
  }

  for (const recipe of state.recipes) {
    const item = document.createElement('article');
    item.className = 'item';
    const top = document.createElement('div');
    top.className = 'item-top';
    const body = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = recipe.name;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${recipe.source || 'lab'} · ${formatDate(recipe.createdAt)}`;
    body.append(title, meta);
    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      const index = state.recipes.findIndex((entry) => entry.id === recipe.id);
      if (index < 0) return;
      const [removed] = state.recipes.splice(index, 1);
      const historyRecord = addHistory('cocktail-removed', `Removed ${removed.name}`, 'Removed from the notebook; this event remains in history.', {
        recipeId: removed.id,
        ingredients: removed.ingredients.map(ingredientText)
      });
      try {
        saveState();
      } catch (error) {
        removeHistoryEntry(historyRecord);
        state.recipes.splice(index, 0, removed);
        throw error;
      }
      renderAll();
    });
    top.append(body, remove);
    item.append(top);

    if (recipe.tagline) {
      const tagline = document.createElement('p');
      tagline.className = 'muted small';
      tagline.textContent = recipe.tagline;
      item.append(tagline);
    }

    const stars = document.createElement('div');
    stars.className = 'stars';
    for (let value = 1; value <= 5; value++) {
      const star = document.createElement('button');
      star.className = `star ${Number(recipe.rating) >= value ? 'active' : ''}`;
      star.type = 'button';
      star.textContent = '★';
      star.setAttribute('aria-label', `Rate ${value} stars`);
      star.addEventListener('click', () => {
        recipe.rating = value;
        addHistory('cocktail-rated', `Rated ${recipe.name} ${value}/5`, recipe.notes ? `Tasting note: ${recipe.notes.slice(0, 140)}` : '', {
          recipeId: recipe.id,
          rating: value,
          ingredients: recipe.ingredients.map(ingredientText)
        });
        saveState();
        renderStats();
        renderHistory();
        [...stars.children].forEach((button, index) => button.classList.toggle('active', index < value));
      });
      stars.append(star);
    }
    item.append(stars);

    const ingredients = document.createElement('p');
    ingredients.className = 'small';
    ingredients.textContent = recipe.ingredients.map(ingredientText).join(' · ');
    item.append(ingredients);

    const note = document.createElement('textarea');
    note.rows = 2;
    note.placeholder = 'Tasting notes and iteration feedback…';
    note.value = recipe.notes || '';
    const actions = document.createElement('div');
    actions.className = 'item-actions';
    const saveNote = document.createElement('button');
    saveNote.className = 'secondary';
    saveNote.textContent = 'Save note';
    saveNote.addEventListener('click', () => {
      recipe.notes = note.value;
      addHistory('cocktail-note', `Updated notes for ${recipe.name}`, note.value.trim().slice(0, 220) || 'Tasting note cleared', {
        recipeId: recipe.id,
        notes: note.value.slice(0, 300),
        ingredients: recipe.ingredients.map(ingredientText)
      });
      saveState();
      renderAll();
    });
    const copy = document.createElement('button');
    copy.className = 'ghost';
    copy.textContent = 'Copy recipe';
    copy.addEventListener('click', () => navigator.clipboard.writeText(recipeToText(recipe)));
    actions.append(saveNote, copy);
    item.append(note, actions);
    list.append(item);
  }
}

function summarizeRatings() {
  return state.recipes
    .filter((recipe) => Number(recipe.rating) > 0 || recipe.notes)
    .slice(0, 12)
    .map((recipe) => ({
      name: recipe.name,
      rating: recipe.rating,
      notes: recipe.notes,
      ingredients: recipe.ingredients.map(ingredientText)
    }));
}

function stableHash(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index++) hash = ((hash << 5) + hash) ^ text.charCodeAt(index);
  return (hash >>> 0).toString(36);
}

function generatedCocktailFingerprint(recipe, brief) {
  return stableHash(JSON.stringify({
    name: normalize(recipe.name),
    ingredients: (recipe.ingredients || []).map((ingredient) => normalize(ingredientText(ingredient))),
    brief: normalize(brief)
  }));
}

function recordGeneratedCocktail(recipe, brief = '') {
  if (!recipe || !Array.isArray(recipe.ingredients) || !recipe.ingredients.length) return null;
  const fingerprint = generatedCocktailFingerprint(recipe, brief);
  const duplicate = (state.history || []).some((entry) => entry.type === 'cocktail-generated' && entry.data?.fingerprint === fingerprint);
  if (duplicate) return null;
  const source = recipe.source === 'ai' ? 'Gemini' : 'Local engine';
  const context = [recipe.tagline, brief ? `Brief: ${brief.slice(0, 160)}` : ''].filter(Boolean).join(' · ');
  return addHistory('cocktail-generated', `Generated ${recipe.name}`, context || `${source} experiment`, {
    fingerprint,
    source: recipe.source || 'local',
    brief: brief.slice(0, 300),
    ingredients: recipe.ingredients.map(ingredientText).slice(0, 14)
  });
}

function recordGeneratedCocktails(recipes, brief = '') {
  return recipes.map((recipe) => recordGeneratedCocktail(recipe, brief)).filter(Boolean);
}

function rollbackHistoryEntries(entries) {
  [...entries].reverse().forEach((entry) => removeHistoryEntry(entry));
}

function presentLocalRecommendations(brief, output) {
  const recommendations = localRecommendations(brief, 3);
  recommendations.forEach((rec) => renderRecommendation(rec, output));
  const recorded = recordGeneratedCocktails(recommendations, brief);
  if (recorded.length) {
    if (!trySaveState()) rollbackHistoryEntries(recorded);
    renderHistory();
  }
}

function buildAiPayload(brief) {
  return {
    brief,
    inventory: state.ingredients.map((ingredient) => ({
      name: ingredient.name,
      category: ingredient.category,
      amount: ingredient.amount,
      notes: ingredient.notes
    })),
    preferences: state.preferences,
    ratings: summarizeRatings(),
    experimentNotes: String(state.experimentNotes || '').slice(0, 2500),
    outputContract: 'Return one original cocktail as strict JSON with name, tagline, ingredients array of {item, amount}, instructions array, pairing, technique, and confidenceScore from 1-99. Invent the drink; do not merely name an existing classic.'
  };
}

function resetUsageIfNeeded() {
  if (state.meta.aiUsage.date !== quotaDayKey()) state.meta.aiUsage = { date: quotaDayKey(), count: 0 };
}

async function generateWithAi() {
  const output = $('#labOutput');
  const status = $('#aiStatus');
  const brief = $('#brief').value.trim();
  resetUsageIfNeeded();

  const blocked = aiQuotaReason();
  if (blocked) {
    status.textContent = `${blocked} Using the offline engine instead.`;
    presentLocalRecommendations(brief, output);
    $('#aiModeBadge').textContent = 'local fallback';
    $('#aiModeBadge').className = 'badge warn';
    return;
  }

  const payload = buildAiPayload(brief);
  const cacheKey = stableHash(JSON.stringify(payload));
  const cached = state.meta.aiCache[cacheKey];
  if (cached) {
    const recipe = { ...cached, source: 'ai' };
    const historyRecord = recordGeneratedCocktail(recipe, brief);
    if (historyRecord) {
      if (!trySaveState()) removeHistoryEntry(historyRecord);
      renderHistory();
    }
    status.textContent = 'Loaded a cached Gemini recommendation without using the API.';
    renderRecommendation(recipe, output);
    return;
  }

  status.textContent = 'Asking Gemini through the secure Cloudflare proxy…';
  $('#aiGenerateBtn').disabled = true;
  try {
    const response = await fetch(AI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lab-Access-Token': accessToken()
      },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const quota = response.status === 429 || result.error === 'quota';
      if (quota) {
        state.meta.aiUsage.quotaHit = true;
        trySaveState();
      }
      throw new Error(result.message || (quota ? 'Gemini free-tier quota is exhausted for now.' : 'The AI proxy is unavailable.'));
    }
    const recipe = normalizeRecipe(result.recommendation || result);
    recipe.source = 'ai';
    recipe.score = recipe.score || recipe.confidenceScore || 0;
    state.meta.aiUsage.count += 1;
    state.meta.aiCache[cacheKey] = recipe;
    const historyRecord = recordGeneratedCocktail(recipe, brief);
    const entries = Object.entries(state.meta.aiCache);
    if (entries.length > 20) {
      state.meta.aiCache = Object.fromEntries(entries.slice(-20));
    }
    try {
      saveState();
    } catch (error) {
      if (historyRecord) removeHistoryEntry(historyRecord);
      throw error;
    }
    status.textContent = `${result.cached ? 'Served from Cloudflare cache' : 'Gemini generated a new experiment'} · ${state.meta.aiUsage.count}/${CLIENT_DAILY_AI_LIMIT} client AI uses today.`;
    $('#aiModeBadge').textContent = 'gemini';
    $('#aiModeBadge').className = 'badge';
    renderRecommendation(recipe, output);
  } catch (error) {
    status.textContent = `${error.message} Falling back to the local engine.`;
    $('#aiModeBadge').textContent = 'local fallback';
    $('#aiModeBadge').className = 'badge warn';
    presentLocalRecommendations(brief, output);
  } finally {
    $('#aiGenerateBtn').disabled = false;
  }
}

function exportData() {
  const data = {
    app: 'THE LAB',
    version: 1,
    exportedAt: new Date().toISOString(),
    state
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `the-lab-backup-${todayKey()}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  state.meta.lastExport = new Date().toISOString();
  saveState();
  renderAll();
}

function exportHistory() {
  const entries = [...(Array.isArray(state.history) ? state.history : [])].sort(historyTimestampSort);
  const lines = [
    '# THE LAB activity history',
    '',
    `Exported ${formatDateTime(new Date().toISOString())}`,
    ''
  ];
  if (!entries.length) lines.push('No history recorded yet.');
  for (const entry of entries) {
    lines.push(`## ${formatDateTime(entry.at)} — ${entry.title}`);
    lines.push(`Type: ${entry.type.replace(/-/g, ' ')}`);
    if (entry.detail) lines.push(entry.detail);
    const ingredients = Array.isArray(entry.data?.ingredients) ? entry.data.ingredients.filter(Boolean) : [];
    if (ingredients.length) lines.push(`Ingredients: ${ingredients.join(' · ')}`);
    lines.push('');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `the-lab-history-${todayKey()}.md`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('#backupStatus').textContent = `Readable history exported with ${entries.length} event${entries.length === 1 ? '' : 's'}.`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeHistory(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => ({
    id: entry.id || uid(),
    type: String(entry.type || 'note').slice(0, 50),
    title: String(entry.title || 'Untitled event').slice(0, 140),
    detail: String(entry.detail || '').slice(0, 300),
    data: isPlainObject(entry.data) ? deepClone(entry.data) : {},
    at: entry.at || new Date().toISOString()
  })).sort(historyTimestampSort).slice(0, HISTORY_LIMIT);
}

function validateBackupShape(incoming) {
  const invalid = 'This file does not look like a valid THE LAB backup.';
  if (!isPlainObject(incoming) || !Array.isArray(incoming.ingredients) || !Array.isArray(incoming.recipes)) throw new Error(invalid);
  if (incoming.preferences !== undefined && !isPlainObject(incoming.preferences)) throw new Error(invalid);
  if (incoming.experimentNotes !== undefined && typeof incoming.experimentNotes !== 'string') throw new Error(invalid);
  if (incoming.history !== undefined && !Array.isArray(incoming.history)) throw new Error(invalid);

  for (const ingredient of incoming.ingredients) {
    if (!isPlainObject(ingredient) || typeof ingredient.name !== 'string' || !ingredient.name.trim()) throw new Error(invalid);
    for (const key of ['id', 'category', 'amount', 'notes', 'photo']) {
      if (ingredient[key] !== undefined && ingredient[key] !== null && typeof ingredient[key] !== 'string') throw new Error(invalid);
    }
    if (ingredient.photo && (ingredient.photo.length > 180000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(ingredient.photo))) throw new Error(invalid);
  }

  for (const entry of incoming.history || []) {
    if (!isPlainObject(entry) || typeof entry.type !== 'string' || typeof entry.title !== 'string' || typeof entry.at !== 'string') throw new Error(invalid);
    if (Number.isNaN(Date.parse(entry.at))) throw new Error(invalid);
    for (const key of ['id', 'detail']) {
      if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== 'string') throw new Error(invalid);
    }
    if (entry.data !== undefined && entry.data !== null && !isPlainObject(entry.data)) throw new Error(invalid);
  }

  for (const recipe of incoming.recipes) {
    if (!isPlainObject(recipe) || typeof recipe.name !== 'string' || !recipe.name.trim()) throw new Error(invalid);
    if (!Array.isArray(recipe.ingredients) || !Array.isArray(recipe.instructions)) throw new Error(invalid);
    if (recipe.instructions.some((step) => typeof step !== 'string')) throw new Error(invalid);
    for (const ingredient of recipe.ingredients) {
      if (typeof ingredient === 'string') continue;
      if (!isPlainObject(ingredient) || typeof (ingredient.item || ingredient.name) !== 'string') throw new Error(invalid);
      if (ingredient.amount !== undefined && ingredient.amount !== null && typeof ingredient.amount !== 'string') throw new Error(invalid);
    }
  }
}

async function importData(file) {
  if (!file) return;
  if (!window.confirm('Importing a backup will replace the data currently stored on this device. Continue?')) return;
  try {
    const parsed = JSON.parse(await file.text());
    const incoming = parsed.state || parsed;
    validateBackupShape(incoming);
    const merged = mergeState(deepClone(defaultState), incoming);
    merged.ingredients = merged.ingredients.map((ingredient) => ({
      ...ingredient,
      id: ingredient.id || uid(),
      category: ingredient.category || 'other',
      amount: ingredient.amount || '',
      notes: ingredient.notes || ''
    }));
    merged.recipes = merged.recipes.map(normalizeRecipe);
    merged.history = normalizeHistory(merged.history);
    state = merged;
    ensureHistorySeeded();
    saveState();
    renderAll();
    $('#backupStatus').textContent = 'Backup imported successfully.';
  } catch (error) {
    $('#backupStatus').textContent = error.message;
  }
}

function wireEvents() {
  $$('.tab').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.view)));
  $$('[data-action-view]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.actionView)));
  $('#inventorySearch')?.addEventListener('input', renderInventory);

  $('#historySearch').addEventListener('input', renderHistory);
  $$('[data-history-filter]').forEach((button) => button.addEventListener('click', () => {
    historyFilter = button.dataset.historyFilter;
    $$('[data-history-filter]').forEach((candidate) => {
      const active = candidate === button;
      candidate.classList.toggle('active', active);
      candidate.setAttribute('aria-pressed', String(active));
    });
    renderHistory();
  }));

  $('#bottlePhotoInput').addEventListener('change', (event) => handleBottlePhotoSelection(event.target.files[0]));
  $('#singleModeBtn').addEventListener('click', () => setIntakeMode('single'));
  $('#batchModeBtn').addEventListener('click', () => setIntakeMode('batch'));
  ['#batchCameraInput', '#batchLibraryInput'].forEach((selector) => $(selector).addEventListener('change', (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    enqueueBatchFiles(files);
  }));
  $('#batchDiscardAllBtn').addEventListener('click', discardAllBatchItems);
  $('#analyzePhotoBtn').addEventListener('click', analyzeBottlePhoto);
  $('#clearPhotoBtn').addEventListener('click', () => clearPendingPhoto('Photo cleared. You can enter the bottle manually or choose another photo.'));

  $('#ingredientForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = $('#ingredientName').value.trim();
    if (!name) return;
    const values = {
      name,
      category: $('#ingredientCategory').value,
      amount: $('#ingredientAmount').value.trim(),
      notes: $('#ingredientNotes').value.trim()
    };
    const keepPhoto = $('#saveBottlePhoto').checked;
    const photo = pendingPhoto && keepPhoto ? pendingPhoto.thumbnailDataUrl : '';
    const existingIndex = state.ingredients.findIndex((entry) => entry.id === editingIngredientId);
    const existing = existingIndex >= 0 ? state.ingredients[existingIndex] : null;
    const previousExisting = existing ? deepClone(existing) : null;
    let addedIngredient = null;
    if (existing) {
      Object.assign(existing, values, { updatedAt: new Date().toISOString() });
      if (photo) existing.photo = photo;
      else if (!keepPhoto) delete existing.photo;
    } else {
      addedIngredient = {
        id: uid(),
        ...values,
        ...(photo ? { photo } : {}),
        createdAt: new Date().toISOString()
      };
      state.ingredients.push(addedIngredient);
    }
    const savedIngredient = existing || addedIngredient;
    const historyRecord = existing
      ? addHistory('inventory-updated', `Updated ${savedIngredient.name}`, inventoryChangeDetail(previousExisting, savedIngredient), { ingredientId: savedIngredient.id })
      : addHistory('inventory-added', `Added ${savedIngredient.name}`, inventoryHistoryDetail(savedIngredient), { ingredientId: savedIngredient.id });
    try {
      saveState();
    } catch {
      removeHistoryEntry(historyRecord);
      if (existing) state.ingredients.splice(existingIndex, 1, previousExisting);
      else state.ingredients = state.ingredients.filter((entry) => entry.id !== addedIngredient.id);
      return;
    }
    editingIngredientId = null;
    $('#ingredientSubmit').textContent = 'Add ingredient';
    event.target.reset();
    $('#saveBottlePhoto').checked = true;
    clearPendingPhoto();
    renderAll();
  });

  $('#preferencesForm').addEventListener('submit', (event) => {
    event.preventDefault();
    state.preferences = {
      strength: $('#prefStrength').value,
      sweetness: Number($('#prefSweetness').value),
      bitterness: Number($('#prefBitterness').value),
      adventure: Number($('#prefAdventure').value),
      likes: $('#prefLikes').value.trim(),
      dislikes: $('#prefDislikes').value.trim()
    };
    saveState();
    renderAll();
  });
  ['#prefSweetness', '#prefBitterness', '#prefAdventure'].forEach((selector) => $(selector).addEventListener('input', updateRangeLabels));

  $('#saveNotesBtn').addEventListener('click', () => {
    state.experimentNotes = $('#experimentNotes').value;
    saveState();
  });

  $('#localGenerateBtn').addEventListener('click', () => {
    const output = $('#labOutput');
    presentLocalRecommendations($('#brief').value.trim(), output);
    $('#aiStatus').textContent = 'Generated locally from inventory, ratings, preferences, and your brief.';
  });
  $('#quickLocalBtn').addEventListener('click', () => {
    switchView('lab');
    $('#localGenerateBtn').click();
  });
  $('#refreshLocalBtn').addEventListener('click', renderHomeSuggestions);
  $('#aiGenerateBtn').addEventListener('click', generateWithAi);
  $('#exportBtn').addEventListener('click', exportData);
  $('#exportHistoryBtn').addEventListener('click', exportHistory);
  $('#importInput').addEventListener('change', (event) => importData(event.target.files[0]));

  const accessInput = $('#accessToken');
  const accessStatus = $('#accessTokenStatus');
  accessInput.value = accessToken();
  accessStatus.textContent = accessToken() ? 'Access token saved on this device.' : 'No access token saved; AI requests will fall back locally.';
  $('#saveAccessToken').addEventListener('click', () => {
    const value = accessInput.value.trim();
    if (value) localStorage.setItem(ACCESS_TOKEN_KEY, value);
    else localStorage.removeItem(ACCESS_TOKEN_KEY);
    accessInput.value = value;
    accessStatus.textContent = value ? 'Access token saved on this device.' : 'Access token removed; AI requests will fall back locally.';
  });

  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('sw.js');
  } catch {
    setStatus('offline cache unavailable', 'warn');
  }
}

const historyWasSeeded = ensureHistorySeeded();
wireEvents();
if (historyWasSeeded) trySaveState();
renderAll();
batchItems = loadBatchItems();
renderBatch();
if (batchItems.length) {
  setIntakeMode('batch');
  $('#batchStatus').textContent = 'Unconfirmed bottles from your last scan are waiting for review.';
}
updateConnection();
registerServiceWorker();
