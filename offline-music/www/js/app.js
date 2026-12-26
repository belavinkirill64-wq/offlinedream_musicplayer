/* ============================================================
   1. НАСТРОЙКИ
   ============================================================ */
const THEMES = { dark:'🌙 Тёмный', light:'☀️ Светлый', neon:'💜 Неон', glass:'🫧 Стекло' };
const SYNC_MODES = { off:'Выкл', any:'Любая сеть', wifi:'Только Wi-Fi' };
const settings = { theme:'dark', autoSync:'wifi', ...JSON.parse(localStorage.getItem('mp_settings') || '{}') };
const saveSettings = () => localStorage.setItem('mp_settings', JSON.stringify(settings));

// Сюда укажите свой сервис метаданных: GET ?title=&artist= -> JSON {artist, album, year, lyrics}
const METADATA_API = null;

const $ = s => document.querySelector(s);
const fmt = s => isFinite(s) ? `${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}` : '0:00';
const clamp = (v,a,b) => Math.min(b, Math.max(a, v));
const setSync = msg => { $('#syncInfo').textContent = msg; };

/* ============================================================
   2. IndexedDB — офлайн-библиотека и очередь загрузок
   ============================================================ */
let dbPromise;
function db() {
  return dbPromise ??= new Promise((res, rej) => {
    const r = indexedDB.open('offline-music', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('tracks', { keyPath: 'id' });
      r.result.createObjectStore('queue', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  });
}
const putTrack  = t  => tx('tracks','readwrite', s => s.put(t));
const getTracks = () => tx('tracks','readonly',  s => s.getAll());
const getQueue  = () => tx('queue','readonly',   s => s.getAll());
const putQueue  = q  => tx('queue','readwrite',  s => s.put(q));
const delQueue  = id => tx('queue','readwrite',  s => s.delete(id));

/* ============================================================
   3. СЕТЬ — определяем состояние и тип соединения
   ============================================================ */
const NetPlugin = () => window.Capacitor?.Plugins?.Network;
const Net = {
  async status() {
    const C = NetPlugin();
    if (C) {
      const s = await C.getStatus();
      return { online: s.connected, type: s.connectionType };   // wifi | cellular | none | unknown
    }
    // Браузер (тестирование на ПК): Network Information API, если есть
    return { online: navigator.onLine, type: navigator.connection?.type ?? 'unknown' };
  },
  onChange(cb) {
    const C = NetPlugin();
    if (C) {
      C.addListener('networkStatusChange', s => cb({ online: s.connected, type: s.connectionType }));
    } else {
      const again = async () => cb(await this.status());
      window.addEventListener('online', again);
      window.addEventListener('offline', again);
    }
  }
};

// Главное правило: синхронизация только если сеть есть и режим разрешает
function canSync(st) {
  if (settings.autoSync === 'off') return false;
  if (!st.online) return false;
  if (settings.autoSync === 'wifi') return st.type === 'wifi';
  return true;
}
function reasonText(st) {
  if (!st.online) return '⚫ Нет сети — работаем офлайн, загрузки ждут';
  if (settings.autoSync === 'off') return 'Авто-скачивание выключено';
  if (!canSync(st)) return '⏸ Ждём Wi-Fi (режим «Только Wi-Fi»)';
  return '✅ Сеть доступна для синхронизации';
}

/* ============================================================
   4. СИНХРОНИЗАЦИЯ — очередь, пауза при потере сети
   ============================================================ */
let syncing = false;
async function runSync() {
  if (syncing) return;
  syncing = true;
  try {
    for (const item of await getQueue()) {
      if ((item.tries || 0) >= 5) continue;             // слишком много неудач — пропускаем
      const st = await Net.status();
      if (!canSync(st)) { setSync(reasonText(st)); break; }   // аккуратная пауза, без ошибок
      setSync(`⬇️ ${item.title}`);
      try {
        const res = await fetch(item.url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        await putTrack({ id: item.id, title: item.title, artist:'', album:'',
                         year: new Date().getFullYear(), lyrics:'', blob, source:'remote' });
        await delQueue(item.id);
      } catch (e) {
        // Сеть могла пропасть посреди загрузки — просто откладываем
        item.tries = (item.tries || 0) + 1;
        await putQueue(item);
        console.warn('Отложено:', item.title, e.message);
      }
    }
    // Дополняем метаданные треков без текста — тоже только при сети
    if (METADATA_API) {
      for (const t of library.filter(t => !t.lyrics)) {
        if (!canSync(await Net.status())) break;
        try { await refreshMetadata(t); } catch {}
      }
    }
  } finally {
    syncing = false;
    await loadLibrary();
    setSync(reasonText(await Net.status()));
  }
}

async function refreshMetadata(t) {
  if (!METADATA_API) return 'Сервис метаданных не настроен (METADATA_API)';
  const st = await Net.status();
  if (!canSync(st)) return st.online ? 'Ждём Wi-Fi — показаны локальные данные'
                                     : 'Нет сети — показаны локальные данные';
  const q = new URLSearchParams({ title: t.title, artist: t.artist || '' });
  const res = await fetch(`${METADATA_API}?${q}`);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const d = await res.json();
  for (const k of ['artist','album','year','lyrics']) if (!t[k] && d[k]) t[k] = String(d[k]);
  await putTrack(t);
  return 'Метаданные обновлены ✔';
}

/* ============================================================
   5. БИБЛИОТЕКА И ВОСПРОИЗВЕДЕНИЕ
   ============================================================ */
let library = [], queue = [], currentId = null, selectedId = null, shuffle = false;
const idxOf = id => library.findIndex(t => t.id === id);
const selectedTrack = () => library.find(t => t.id === selectedId);

async function loadLibrary() {
  library = (await getTracks()).sort((a,b) => a.title.localeCompare(b.title));
  queue = await getQueue();
  renderLibrary();
}

function renderLibrary() {
  const ul = $('#list'); ul.innerHTML = '';
  library.forEach((t, i) => {
    const li = document.createElement('li');
    li.className = 'item' + (t.id === currentId ? ' playing' : '');
    li.innerHTML = `<span class="ico">${t.source==='remote' ? '☁️' : '🎵'}</span>
      <div class="meta"><b></b><small></small></div>
      <button class="play" aria-label="Играть">▶️</button>`;
    li.querySelector('b').textContent = t.title;
    li.querySelector('small').textContent = [t.artist, t.album].filter(Boolean).join(' • ') || '—';
    li.onclick = () => openTrack(t.id);
    li.querySelector('.play').onclick = e => { e.stopPropagation(); playIndex(i); };
    ul.append(li);
  });
  queue.forEach(q => {
    const li = document.createElement('li');
    li.className = 'item';
    li.innerHTML = `<span class="ico">⏳</span><div class="meta"><b></b><small>Ждёт сети (${q.tries||0} повт.)</small></div>`;
    li.querySelector('b').textContent = q.title;
    ul.append(li);
  });
}

// --- Аудио-движок ---
const audio = new Audio();
let ctx = null, N = null;
let mix = { bass:0, bands:[0,0,0,0], boost:0 };
let mixId = null;
const BANDS = [60, 250, 1000, 8000];
const DEFAULT_MIX = { bass:0, bands:[0,0,0,0], boost:0 };
const loadMix = id => JSON.parse(localStorage.getItem('mix_' + id)) || structuredClone(DEFAULT_MIX);

function initAudio() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaElementSource(audio);
  const bass = ctx.createBiquadFilter(); bass.type = 'lowshelf'; bass.frequency.value = 100;
  const bands = BANDS.map(f => {
    const b = ctx.createBiquadFilter(); b.type = 'peaking'; b.frequency.value = f; b.Q.value = 1; return b;
  });
  const booster = ctx.createGain();
  // Лимитер: не даёт бустеру уйти в жёсткий клип
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6; limiter.knee.value = 3; limiter.ratio.value = 12;
  limiter.attack.value = 0.003; limiter.release.value = 0.25;

  let node = src;
  for (const n of [bass, ...bands, booster, limiter]) { node.connect(n); node = n; }
  node.connect(ctx.destination);
  N = { bass, bands, booster };
  applyMix();
}

function applyMix() {
  if (!ctx || mixId !== currentId) return;   // микшер влияет только на играющий трек
  const t = ctx.currentTime, tc = 0.05;
  N.bass.gain.setTargetAtTime(mix.bass, t, tc);
  N.bands.forEach((b, i) => b.gain.setTargetAtTime(mix.bands[i], t, tc));
  N.booster.gain.setTargetAtTime(10 ** (clamp(mix.boost, 0, 6) / 20), t, tc);   // максимум +6 дБ
}

function playIndex(i) {
  const t = library[i];
  if (!t) return;
  currentId = mixId = t.id;
  mix = loadMix(t.id);
  initAudio();
  if (audio.src) URL.revokeObjectURL(audio.src);
  audio.src = URL.createObjectURL(t.blob);
  ctx.resume();
  audio.play();
  applyMix();
  $('#nowTitle').textContent = (t.artist ? t.artist + ' — ' : '') + t.title;
  renderLibrary();
}

function next() {
  if (!library.length) return;
  let i;
  if (shuffle && library.length > 1) {
    do { i = Math.floor(Math.random() * library.length); } while (i === idxOf(currentId));
  } else {
    i = (idxOf(currentId) + 1) % library.length;
  }
  playIndex(i);
}
function prev() {
  if (!library.length) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  playIndex((idxOf(currentId) - 1 + library.length) % library.length);
}

audio.addEventListener('timeupdate', () => {
  $('#seek').value = audio.duration ? audio.currentTime / audio.duration * 100 : 0;
  $('#time').textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
});
audio.onplay  = () => $('#play').textContent = '⏸';
audio.onpause = () => $('#play').textContent = '▶️';
audio.onended = next;

/* ============================================================
   6. ЭКРАНЫ И ОБРАБОТЧИКИ
   ============================================================ */
function show(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  window.scrollTo(0, 0);
}
document.addEventListener('click', e => {
  const g = e.target.closest('[data-go]');
  if (g) show(g.dataset.go);
});

function openTrack(id) {
  selectedId = id;
  const t = selectedTrack();
  $('#fArtist').value = t.artist || '';
  $('#fTitle').value  = t.title  || '';
  $('#fAlbum').value  = t.album  || '';
  $('#fYear').value   = t.year   || '';
  $('#fLyrics').value = t.lyrics || '';
  $('#metaStatus').textContent = t.lyrics ? '' : 'Текста нет локально. Нажмите «Сверить в сети», когда появится интернет.';
  show('track');
}

$('#saveTrack').onclick = async () => {
  const t = selectedTrack();
  Object.assign(t, { artist: $('#fArtist').value, title: $('#fTitle').value, album: $('#fAlbum').value,
                     year: $('#fYear').value, lyrics: $('#fLyrics').value });
  await putTrack(t);
  await loadLibrary();
  $('#metaStatus').textContent = 'Сохранено локально ✔';
};

$('#refreshMeta').onclick = async () => {
  try { $('#metaStatus').textContent = await refreshMetadata(selectedTrack()); await loadLibrary(); }
  catch (e) { $('#metaStatus').textContent = 'Ошибка сети, попробуем позже: ' + e.message; }
};

$('#openMixer').onclick = () => {
  mixId = selectedId;
  mix = loadMix(selectedId);
  syncSliders();
  show('mixer');
};

$('#fileInput').onchange = async e => {
  for (const f of e.target.files) {
    const m = f.name.replace(/\.[^.]+$/, '').split(' - ');
    await putTrack({
      id: 'l_' + Date.now() + Math.random().toString(36).slice(2),
      title: m.length > 1 ? m.slice(1).join(' - ') : m[0],
      artist: m.length > 1 ? m[0] : '',
      album: '',
      year: new Date(f.lastModified).getFullYear(),   // дата создания файла
      lyrics: '', blob: f, source: 'local'
    });
  }
  e.target.value = '';
  await loadLibrary();
};

$('#addUrlBtn').onclick = async () => {
  const url = $('#urlInput').value.trim();
  if (!/^https?:\/\//.test(url)) return;
  const title = decodeURIComponent(url.split('/').pop() || 'Трек').replace(/\.[^.]+$/, '');
  await putQueue({ id: 'q_' + Date.now(), url, title, tries: 0 });
  $('#urlInput').value = '';
  await loadLibrary();
  runSync();
};

$('#shuffleBtn').onclick = () => {
  shuffle = !shuffle;
  $('#shuffleBtn').classList.toggle('accent', shuffle);
};

$('#play').onclick = () => {
  if (currentId === null) { if (library.length) playIndex(0); return; }
  initAudio(); ctx.resume();
  audio.paused ? audio.play() : audio.pause();
};
$('#next').onclick = next;
$('#prev').onclick = prev;
$('#seek').oninput = e => { if (audio.duration) audio.currentTime = e.target.value / 100 * audio.duration; };

/* ============================================================
   7. МИКШЕР: ползунки, пресеты, «Авто»
   ============================================================ */
const PRESETS = {
  'Плоский': { bass:0, bands:[0,0,0,0],  boost:0 },
  'Рок':     { bass:4, bands:[3,-1,2,4], boost:0 },
  'Поп':     { bass:2, bands:[1,2,1,2],  boost:0 },
  'Вокал':   { bass:0, bands:[-2,3,4,1], boost:0 },
  'Клуб':    { bass:7, bands:[5,0,0,2],  boost:3 },
};

const SLIDERS = [
  { label:'🔊 Басс', min:0, max:12, get:()=>mix.bass, set:v=>mix.bass=v },
  ...BANDS.map((f,i) => ({
    label:`🎛️ ${f>=1000 ? f/1000+' кГц' : f+' Гц'}`, min:-12, max:12,
    get:()=>mix.bands[i], set:v=>mix.bands[i]=v })),
  { label:'🚀 Бустер', min:0, max:6, get:()=>mix.boost, set:v=>mix.boost=v },
];

function buildMixer() {
  const box = $('#sliders'); box.innerHTML = '';
  SLIDERS.forEach(s => {
    const row = document.createElement('label'); row.className = 'slider';
    row.innerHTML = `<span><span></span><b></b></span><input type="range" min="${s.min}" max="${s.max}" step="0.5">`;
    row.querySelector('span span').textContent = s.label;
    s.el = row.querySelector('input'); s.out = row.querySelector('b');
    s.el.oninput = () => { s.set(+s.el.value); s.out.textContent = s.el.value + ' dB'; commit(); };
    box.append(row);
  });
  const pbox = $('#presets'); pbox.innerHTML = '';
  Object.entries(PRESETS).forEach(([name, p]) => {
    const b = document.createElement('button'); b.className = 'chip'; b.textContent = name;
    b.onclick = () => { mix = structuredClone(p); syncSliders(); commit(); };
    pbox.append(b);
  });
}
function syncSliders() {
  SLIDERS.forEach(s => { s.el.value = s.get(); s.out.textContent = s.get() + ' dB'; });
}
function commit() {
  if (mixId) localStorage.setItem('mix_' + mixId, JSON.stringify(mix));
  applyMix();
}

$('#resetBtn').onclick = () => { mix = structuredClone(DEFAULT_MIX); syncSliders(); commit(); };

// «Авто»: анализируем сам файл — громкость, доля баса
async function analyzeBlob(blob) {
  const bytes = await blob.arrayBuffer();
  const dec = new OfflineAudioContext(1, 1, 44100);
  const buf = await dec.decodeAudioData(bytes);
  const mono = buf.getChannelData(0);
  const rms = d => { let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i]; return Math.sqrt(s / d.length); };
  const rmsAll = rms(mono);

  // Низкие частоты (до 150 Гц) через lowpass в оффлайн-контексте
  const off = new OfflineAudioContext(1, mono.length, buf.sampleRate);
  const b = off.createBuffer(1, mono.length, buf.sampleRate);
  b.copyToChannel(mono, 0);
  const src = off.createBufferSource(); src.buffer = b;
  const lp = off.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 150;
  src.connect(lp).connect(off.destination); src.start();
  const low = await off.startRendering();
  return { rmsAll, rmsLow: rms(low.getChannelData(0)) };
}

$('#autoBtn').onclick = async () => {
  const t = selectedTrack();
  $('#autoStatus').textContent = 'Анализирую трек…';
  try {
    const { rmsAll, rmsLow } = await analyzeBlob(t.blob);
    const ratio = rmsLow / (rmsAll || 1e-6);
    // Тихий трек — поднимаем бустером (до +6 дБ), громкий — не трогаем
    const boost = clamp(20 * Math.log10(0.2 / (rmsAll || 1e-6)), 0, 6);
    // Бас уже силён — добавляем мало, слабый бас — подтягиваем
    const bass = ratio > 0.5 ? 0 : ratio > 0.3 ? 3 : 6;
    mix = { bass, bands: [bass > 3 ? 1 : 0, 0, 1, 2], boost: +boost.toFixed(1) };
    syncSliders(); commit();
    $('#autoStatus').textContent = `Готово: бустер +${boost.toFixed(1)} дБ, бас +${bass} дБ. Бустер ограничен лимитером.`;
  } catch (e) {
    $('#autoStatus').textContent = 'Не удалось проанализировать файл.';
  }
};

/* ============================================================
   8. НАСТРОЙКИ: темы и режим авто-скачивания
   ============================================================ */
function applyTheme() { document.body.dataset.theme = settings.theme; }
function buildSeg(el, map, key, after) {
  el.innerHTML = '';
  for (const [k, label] of Object.entries(map)) {
    const b = document.createElement('button');
    b.className = 'chip' + (settings[key] === k ? ' on' : '');
    b.textContent = label;
    b.onclick = () => { settings[key] = k; saveSettings(); buildSeg(el, map, key, after); after?.(); };
    el.append(b);
  }
}

/* ============================================================
   9. ЗАПУСК
   ============================================================ */
let netState = { online: false, type: 'none' };
function renderNet() {
  $('#netBadge').textContent = !netState.online ? '⚫ офлайн'
    : netState.type === 'wifi' ? '📶 Wi-Fi' : '📱 ' + netState.type;
}

async function init() {
  applyTheme();
  buildMixer();
  buildSeg($('#themes'), THEMES, 'theme', applyTheme);
  buildSeg($('#syncModes'), SYNC_MODES, 'autoSync', () => { setSync(reasonText(netState)); runSync(); });

  await loadLibrary();
  netState = await Net.status();
  renderNet();
  setSync(reasonText(netState));

  // Сеть появилась — запускаем очередь; пропала — очередь сама встаёт на паузу
  Net.onChange(st => { netState = st; renderNet(); setSync(reasonText(st)); runSync(); });
  runSync();
}
init();
