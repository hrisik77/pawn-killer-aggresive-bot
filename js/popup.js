'use strict';

const SUPPORTED_RE = /^https:\/\/(?:www\.)?(?:chess\.com|lichess\.org)\//i;
const btnOffline = document.getElementById('btnOffline');
const btnLive = document.getElementById('btnLive');
const livePill = document.getElementById('livePill');
const hint = document.getElementById('hint');

let currentTab = null;

function renderLiveState(active, supported) {
  btnLive.disabled = !supported;
  btnLive.classList.toggle('available', Boolean(supported && !active));
  btnLive.classList.toggle('active', Boolean(active && supported));
  livePill.textContent = !supported ? 'N/A' : active ? 'ON' : 'READY';
  hint.textContent = supported
    ? (active ? 'Highlighting best moves on this board.' : 'Board detected — click to enable live suggestions.')
    : 'Open Chess.com or Lichess for live suggestions.';
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  const supported = Boolean(tab && SUPPORTED_RE.test(tab.url || ''));
  if (!supported) {
    renderLiveState(false, false);
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'get-tab-state',
      tabId: tab.id,
    });
    renderLiveState(Boolean(res && res.active), true);
  } catch (_) {
    renderLiveState(false, true);
  }
}

btnOffline.addEventListener('click', () => {
  chrome.runtime.sendMessage({ target: 'background', type: 'open-offline' });
  window.close();
});

btnLive.addEventListener('click', async () => {
  if (!currentTab || !currentTab.id) return;
  btnLive.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'toggle-live',
      tabId: currentTab.id,
      url: currentTab.url,
    });
    renderLiveState(Boolean(res && res.active), true);
  } catch (err) {
    hint.textContent = err && err.message ? err.message : String(err);
    btnLive.disabled = false;
  }
});

init();
