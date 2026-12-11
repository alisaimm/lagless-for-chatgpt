const BUFFER_PRESETS = {
  tight: 0,
  balanced: 1000,
  wide: 2200,
};

const DEFAULT_SETTINGS = {
  enabled: true,
  bufferPreset: 'tight',
};

const statusEl = document.getElementById('status');
const enabledToggle = document.getElementById('enabledToggle');
const primaryLabelEl = document.getElementById('primaryLabel');
const skippedBlocksEl = document.getElementById('skippedBlocks');
const skippedSubEl = document.getElementById('skippedSub');
const warmBlocksEl = document.getElementById('warmBlocks');
const warmSubEl = document.getElementById('warmSub');
const bufferValueEl = document.getElementById('bufferValue');
const presetButtons = [...document.querySelectorAll('.preset')];
const remeasureBtn = document.getElementById('remeasureBtn');

let activeTabId = null;

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

function normalizePreset(value) {
  if (value === 'balanced' || value === 'wide') return value;
  return 'tight';
}

function renderPreset(preset) {
  const safe = normalizePreset(preset);
  const px = BUFFER_PRESETS[safe];
  bufferValueEl.textContent = px <= 0 ? 'Auto (browser)' : `±${formatNumber(px)} px`;
  for (const btn of presetButtons) {
    btn.classList.toggle('is-selected', btn.dataset.preset === safe);
  }
}

function setStatus(label, tone = 'idle') {
  statusEl.textContent = label;
  statusEl.dataset.tone = tone;
}

function renderDisconnected(label) {
  setStatus(label, 'idle');
  primaryLabelEl.textContent = 'Locked blocks';
  skippedBlocksEl.textContent = '—';
  skippedSubEl.textContent = '—';
  warmBlocksEl.textContent = '—';
  warmSubEl.textContent = '—';
  remeasureBtn.disabled = true;
}

function renderStats(stats) {
  if (!stats) {
    renderDisconnected('Reload tab');
    return;
  }

  enabledToggle.checked = Boolean(stats.enabled);
  renderPreset(stats.bufferPreset);

  if (!stats.enabled) {
    setStatus('Paused', 'idle');
    primaryLabelEl.textContent = 'Locked blocks';
    skippedBlocksEl.textContent = '0';
    skippedSubEl.textContent = 'native rendering';
    warmBlocksEl.textContent = '—';
    warmSubEl.textContent = '—';
    remeasureBtn.disabled = true;
    return;
  }

  if (!stats.attached) {
    setStatus('Waiting', 'idle');
    primaryLabelEl.textContent = 'Locked blocks';
    skippedBlocksEl.textContent = '0';
    skippedSubEl.textContent = 'no thread open';
    warmBlocksEl.textContent = '0';
    warmSubEl.textContent = '0 nodes';
    remeasureBtn.disabled = true;
    return;
  }

  const totalNodes = stats.skippedNodes + stats.warmNodes;
  setStatus('Active', 'active');

  if (Number(stats.bufferPx) <= 0) {
    primaryLabelEl.textContent = 'Locked blocks';
    skippedBlocksEl.textContent = formatNumber(stats.totalBlocks);
    skippedSubEl.textContent =
      stats.totalBlocks > 0 ? `${formatNumber(totalNodes)} nodes` : 'no blocks yet';
    warmBlocksEl.textContent = 'Auto';
    warmSubEl.textContent = 'zero observer';
  } else {
    const pct = totalNodes > 0 ? Math.round((stats.skippedNodes / totalNodes) * 100) : 0;
    primaryLabelEl.textContent = 'Skipped blocks';
    skippedBlocksEl.textContent = formatNumber(stats.skippedBlocks);
    skippedSubEl.textContent =
      stats.totalBlocks > 0
        ? `${pct}% of ${formatNumber(totalNodes)} nodes`
        : 'no blocks yet';
    warmBlocksEl.textContent = formatNumber(stats.warmBlocks);
    warmSubEl.textContent = `~${formatNumber(stats.warmNodes)} nodes`;
  }

  remeasureBtn.disabled = false;
}

function queryActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs[0] ? tabs[0] : null);
    });
  });
}

function sendTabMessage(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response ?? null);
    });
  });
}

function isChatGptUrl(url) {
  if (!url) return false;
  return url.startsWith('https://chatgpt.com/') || url.startsWith('https://chat.openai.com/');
}

async function refreshStats() {
  if (activeTabId === null) {
    renderDisconnected('Open ChatGPT');
    return;
  }
  const stats = await sendTabMessage(activeTabId, { type: 'getStats' });
  renderStats(stats);
}

enabledToggle.addEventListener('change', () => {
  chrome.storage.local.set({ enabled: enabledToggle.checked }, () => {
    setTimeout(refreshStats, 150);
  });
});

for (const btn of presetButtons) {
  btn.addEventListener('click', () => {
    const bufferPreset = normalizePreset(btn.dataset.preset);
    renderPreset(bufferPreset);
    chrome.storage.local.set({ bufferPreset }, () => {
      setTimeout(refreshStats, 250);
      setTimeout(refreshStats, 850);
    });
  });
}

remeasureBtn.addEventListener('click', async () => {
  if (activeTabId === null) return;
  remeasureBtn.disabled = true;
  const stats = await sendTabMessage(activeTabId, { type: 'remeasure' });
  renderStats(stats);
});

async function init() {
  chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
    enabledToggle.checked = Boolean(stored.enabled);
    renderPreset(stored.bufferPreset);
  });

  const tab = await queryActiveTab();
  if (!tab || !tab.id || !isChatGptUrl(tab.url)) {
    activeTabId = null;
    renderDisconnected('Open ChatGPT');
    return;
  }

  activeTabId = tab.id;
  await refreshStats();
}

init();
