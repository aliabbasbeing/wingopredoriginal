// state.js
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const HISTORY_RETENTION_HOURS = 48;
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_HOURS * 60 * 60 * 1000;
export const HISTORY_LIMIT = HISTORY_RETENTION_MS / 30000;
export const SNAPSHOT_HISTORY_LIMIT = 50;
const DEFAULT_NOTIFY_CONFIG = {
  topic: 'wingo-ali',
  threshold: 6
};

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ─── In-Memory State ───────────────────────────────────────────────
export let history = [];          // Array of prediction records
export let lastPrediction = null; // { period, guess, num, actual, correct, ... }
export let lastPeriod = null;     // String — last resolved period
export let lastPeriodForTimer = null;
export let prevPeriod = null;
export let notifyConfig = { ...DEFAULT_NOTIFY_CONFIG };

// Setters (needed because ES modules export bindings)
export function setHistory(val) { history = val; }
export function setLastPrediction(val) { lastPrediction = val; }
export function setLastPeriod(val) { lastPeriod = val; }
export function setLastPeriodForTimer(val) { lastPeriodForTimer = val; }
export function setPrevPeriod(val) { prevPeriod = val; }
export function setNotifyConfig(val) {
  notifyConfig = sanitizeNotifyConfig(val);
}

// ─── Persistence ──────────────────────────────────────────────────

/**
 * Save history + meta to disk.
 * Call this on every new period (not every second).
 */
export function saveState() {
  try {
    history = pruneHistoryEntries(history);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      lastPeriod,
      lastPrediction,
      notifyConfig,
      savedAt: Date.now()
    }, null, 2));
  } catch (e) {
    console.error('[State] Save error:', e.message);
  }
}

/**
 * Load history from disk on server startup.
 * No expiry — history is permanent until manually cleared.
 */
export function loadState() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
      history = JSON.parse(raw);
      // Deduplicate (same logic as HTML file)
      const seenLoad = new Set();
      history = history.filter(h => {
        const key = h.period + '|' + h.timestamp;
        if (seenLoad.has(h.period) && h.actual !== 'loading...') return false;
        if (seenLoad.has(key)) return false;
        seenLoad.add(h.period);
        seenLoad.add(key);
        return true;
      });
      history = pruneHistoryEntries(history);
      console.log(`[State] Loaded ${history.length} history records from disk.`);
    }
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const s = JSON.parse(raw);
      lastPeriod = s.lastPeriod || null;
      lastPrediction = s.lastPrediction || null;
      notifyConfig = sanitizeNotifyConfig(s.notifyConfig);
      console.log(`[State] Loaded lastPeriod: ${lastPeriod}`);
    }
  } catch (e) {
    console.error('[State] Load error:', e.message);
    history = [];
    lastPrediction = null;
    lastPeriod = null;
  }
}

/**
 * Full reset — clears memory + disk.
 */
export function resetState() {
  history = [];
  lastPrediction = null;
  lastPeriod = null;
  lastPeriodForTimer = null;
  prevPeriod = null;
  try {
    if (fs.existsSync(HISTORY_FILE)) fs.unlinkSync(HISTORY_FILE);
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      lastPeriod,
      lastPrediction,
      notifyConfig,
      savedAt: Date.now()
    }, null, 2));
  } catch (e) {}
  console.log('[State] Full reset done.');
}

/**
 * Returns current state snapshot for WebSocket broadcast / API.
 */
export function getStateSnapshot() {
  history = pruneHistoryEntries(history);
  const wins = history.filter(h => h.correct === true).length;
  const losses = history.filter(h => h.correct === false).length;
  const total = wins + losses;
  const accuracy = total > 0 ? Math.round((wins / total) * 100) : null;
  const maxLossStreak = computeMaxLossStreak(history);
  const currentLossStreak = computeCurrentLossStreak(history);

  return {
    history: history.slice(0, SNAPSHOT_HISTORY_LIMIT),
    historyCount: history.length,
    lastPrediction,
    lastPeriod,
    notifyConfig,
    stats: { wins, losses, total, accuracy, maxLossStreak, currentLossStreak }
  };
}

export function pruneHistory() {
  history = pruneHistoryEntries(history);
  return history;
}

function sanitizeNotifyConfig(config) {
  const topic = String(config?.topic || DEFAULT_NOTIFY_CONFIG.topic).trim() || DEFAULT_NOTIFY_CONFIG.topic;
  const thresholdRaw = Number(config?.threshold);
  const threshold = Number.isFinite(thresholdRaw)
    ? Math.max(1, Math.floor(thresholdRaw))
    : DEFAULT_NOTIFY_CONFIG.threshold;
  return { topic, threshold };
}

function pruneHistoryEntries(entries) {
  const cutoff = Date.now() - HISTORY_RETENTION_MS;
  const trimmed = entries.filter((entry, index) => {
    const timestamp = Number(entry?.timestamp);
    if (Number.isFinite(timestamp) && timestamp > 0) {
      return timestamp >= cutoff;
    }
    return index < HISTORY_LIMIT;
  });
  return trimmed.slice(0, HISTORY_LIMIT);
}

function computeMaxLossStreak(hist) {
  let max = 0, cur = 0;
  for (let i = 0; i < hist.length; i++) {
    if (hist[i].correct === false) { cur++; if (cur > max) max = cur; }
    else if (hist[i].correct === true) { cur = 0; }
  }
  return max;
}

function computeCurrentLossStreak(hist) {
  // Dedupe first
  const recentCompleted = hist.filter(h => h.actual !== 'loading...' && typeof h.correct === 'boolean');
  const seen = new Set();
  const deduped = recentCompleted.filter(h => {
    if (seen.has(h.period)) return false;
    seen.add(h.period);
    return true;
  });
  let streak = 0;
  for (let i = 0; i < deduped.length; i++) {
    if (deduped[i].correct === false) streak++;
    else break;
  }
  return streak;
}
