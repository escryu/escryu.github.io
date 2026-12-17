/* J.A.R.V.I.S for iPad — 웹앱 음성 비서 */
'use strict';
(() => {
const $ = s => document.querySelector(s);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('jv.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('jv.' + k, JSON.stringify(v)); } catch (e) {} }
};
const pad = n => String(n).padStart(2, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ───────────── 설정 ───────────── */
const DEF = { name: '주인님', bday: '', voice: '', gender: 'male', pitch: 0, rate: 1.0, color: 'cyan', city: '', idle: true, wake: true, hourly: false, aiKey: '', aiModel: 'claude-opus-5-5', ttsKey: '', ttsVoice: 'ko-KR-Chirp3-HD-Charon', musicSvc: 'youtube' };
const S = Object.assign({}, DEF, LS.get('settings', {}));
const saveS = () => LS.set('settings', S);
const COLORS = {
  cyan: [0, 212, 255], red: [255, 70, 70], gold: [255, 196, 60], green: [60, 255, 150],
  purple: [180, 120, 255], orange: [255, 140, 40], pink: [255, 110, 190], white: [225, 240, 255]
};
const WARN = [255, 90, 80];
let RGB = COLORS[S.color] || COLORS.cyan;
function applyColor(name) {
  if (!COLORS[name]) name = 'cyan';
  S.color = name; RGB = COLORS[name];
  document.documentElement.style.setProperty('--c', RGB.join(','));
}
applyColor(S.color);

/* ───────────── 로그 / UI ───────────── */
const logEl = $('#log');
function log(cls, text) {
  const d = document.createElement('div');
  d.className = cls; d.textContent = text;
  logEl.appendChild(d);
  while (logEl.children.length > 40) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}
function logLink(url, label) {
  const a = document.createElement('a');
  a.className = 'mediaBtn'; a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = label;
  logEl.appendChild(a); logEl.scrollTop = logEl.scrollHeight;
}
let toastT = 0;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
function setSrc(txt) { $('#src').textContent = txt || ''; }

/* ───────────── 오디오 ───────────── */
let AC = null, master = null;
function audio() {
  if (!AC) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return null;
    AC = new C();
    master = AC.createGain(); master.gain.value = 0.9; master.connect(AC.destination);
  }
  if (AC.state === 'suspended') AC.resume();
  return AC;
}
// iOS 오디오 세션: 마이크를 쓰는 동안만 'play-and-record', 끝나면 'playback'으로 되돌려 이어폰 출력을 유지
function setSession(type) { try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch (e) {} }
function restoreRoute() {
  setSession('playback');
  // 경로가 바뀐 뒤 오디오 엔진을 한 번 깨워 현재 출력(이어폰)으로 다시 붙임
  if (AC && AC.state === 'running') AC.suspend().then(() => AC.resume()).catch(() => {});
}
setSession('playback');
function tone(freq, start, dur, vol = 0.25, type = 'sine', dest) {
  const a = audio(); if (!a) return;
  const o = a.createOscillator(), g = a.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0, start);
  g.gain.linearRampToValueAtTime(vol, start + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  o.connect(g); g.connect(dest || master); o.start(start); o.stop(start + dur + 0.05);
}
function chirp(up = true) {
  const a = audio(); if (!a) return; const t = a.currentTime;
  tone(up ? 880 : 1320, t, 0.09, 0.12); tone(up ? 1320 : 880, t + 0.08, 0.12, 0.12);
}

/* 울림 (알람·타이머) */
let ring = null; // {kind, label, until, timer}
function ringStart(kind, label, ms) {
  ringStop(true);
  const a = audio();
  const beepSet = () => {
    if (!a) return; const t = a.currentTime;
    if (kind === 'alarm') { [0, .18, .36, .54].forEach((d, i) => tone(i % 2 ? 1046 : 1318, t + d, 0.16, 0.3, 'square')); }
    else { [0, .15, .3].forEach(d => tone(988, t + d, 0.12, 0.28, 'square')); }
  };
  beepSet();
  ring = { kind, label, until: Date.now() + ms, timer: setInterval(() => {
    if (!ring) return;
    if (Date.now() > ring.until) { ringStop(); return; }
    beepSet();
  }, 1000) };
  ring.done = new Promise(r => ring.resolve = r);
  return ring.done;
}
function ringStop(silent) {
  if (!ring) return false;
  clearInterval(ring.timer);
  const r = ring; ring = null; r.resolve && r.resolve(silent ? 'replaced' : 'stopped');
  return true;
}

/* ───────────── 음악 (자작 로파이 루프) ───────────── */
const Music = (() => {
  let on = false, gain = null, vol = 0.5, step = 0, next = 0, timer = 0, noiseBuf = null, duck = 1;
  const BPM = 84, SPB = 60 / BPM / 2; // 8분음표
  const mtof = m => 440 * Math.pow(2, (m - 69) / 12);
  // A단조 진행: Am9 – Fmaj7 – Dm9 – E7sus → E7
  const CH = [[57, 60, 64, 67, 71], [53, 57, 60, 64, 67], [50, 53, 57, 60, 64], [52, 57, 59, 62, 64], [57, 60, 64, 67, 71], [53, 57, 60, 64, 69], [50, 53, 57, 62, 65], [52, 56, 59, 62, 64]];
  const BASS = [45, 41, 38, 40, 45, 41, 38, 40];
  const PENTA = [69, 72, 74, 76, 79, 81, 84];
  function noise() {
    const a = audio(); if (noiseBuf) return noiseBuf;
    noiseBuf = a.createBuffer(1, a.sampleRate * 0.5, a.sampleRate);
    const d = noiseBuf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return noiseBuf;
  }
  function hit(t, type) {
    const a = audio();
    if (type === 'kick') {
      const o = a.createOscillator(), g = a.createGain();
      o.frequency.setValueAtTime(130, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.18);
      g.gain.setValueAtTime(0.9, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      o.connect(g); g.connect(gain); o.start(t); o.stop(t + 0.4); return;
    }
    const s = a.createBufferSource(); s.buffer = noise();
    const f = a.createBiquadFilter(), g = a.createGain();
    if (type === 'snare') { f.type = 'bandpass'; f.frequency.value = 1800; f.Q.value = 0.7; g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2); }
    else { f.type = 'highpass'; f.frequency.value = 7000; g.gain.setValueAtTime(type === 'ohat' ? 0.1 : 0.06, t); g.gain.exponentialRampToValueAtTime(0.001, t + (type === 'ohat' ? 0.25 : 0.05)); }
    s.connect(f); f.connect(g); g.connect(gain); s.start(t); s.stop(t + 0.3);
  }
  function pad(t, notes, dur) {
    const a = audio();
    const lp = a.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 1500; lp.Q.value = 0.4;
    const g = a.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.07, t + 0.6); g.gain.setValueAtTime(0.07, t + dur - 0.5); g.gain.linearRampToValueAtTime(0, t + dur);
    lp.connect(g); g.connect(gain);
    notes.forEach((n, i) => { [-4, 4].forEach(det => {
      const o = a.createOscillator(); o.type = i === 0 ? 'triangle' : 'sine'; o.frequency.value = mtof(n); o.detune.value = det;
      o.connect(lp); o.start(t); o.stop(t + dur + 0.05);
    }); });
  }
  function sched() {
    const a = audio();
    while (next < a.currentTime + 0.15) {
      const bar = Math.floor(step / 8) % 8, s8 = step % 8, swing = (s8 % 2) ? SPB * 0.16 : 0, t = next + swing;
      if (s8 === 0) { pad(t, CH[bar], SPB * 8); }
      if (s8 === 0 || s8 === 5) tone(mtof(BASS[bar]), t, SPB * 2.2, 0.32, 'sine', gain);
      if (s8 === 3 && bar % 2) tone(mtof(BASS[bar] + 7), t, SPB, 0.2, 'sine', gain);
      if (s8 === 0 || s8 === 5 || (s8 === 7 && bar % 4 === 3)) hit(t, 'kick');
      if (s8 === 2 || s8 === 6) hit(t, 'snare');
      hit(t, s8 === 7 ? 'ohat' : 'hat');
      if (Math.random() < 0.18 && s8 % 2 === 0) tone(mtof(PENTA[Math.floor(Math.random() * PENTA.length)]), t, SPB * 1.6, 0.06, 'triangle', gain);
      next += SPB; step++;
    }
  }
  return {
    get on() { return on; },
    start() {
      const a = audio(); if (!a || on) return;
      gain = a.createGain(); gain.gain.value = vol * duck; gain.connect(master);
      on = true; step = 0; next = a.currentTime + 0.1; timer = setInterval(sched, 30);
    },
    stop() {
      if (!on) return; on = false; clearInterval(timer);
      const g = gain; try { g.gain.setTargetAtTime(0, AC.currentTime, 0.2); } catch (e) {} setTimeout(() => g.disconnect(), 1200);
    },
    volume(d) { vol = Math.max(0.05, Math.min(1, vol + d)); if (gain) gain.gain.setTargetAtTime(vol * duck, AC.currentTime, 0.1); return Math.round(vol * 100); },
    duck(on2) { duck = on2 ? 0.3 : 1; if (gain) gain.gain.setTargetAtTime(vol * duck, AC.currentTime, 0.25); }
  };
})();

/* ───────────── 음성 출력 (TTS) ───────────── */
const synth = window.speechSynthesis;
let voices = [];
function loadVoices() {
  if (!synth) return;
  voices = synth.getVoices().filter(v => /^ko/i.test(v.lang));
  const sel = $('#voiceSel'); if (!sel) return;
  const cur = sel.value || S.voice;
  sel.innerHTML = '<option value="">자동 (성별 설정에 맞춤)</option>' + voices.map(v => `<option value="${v.name}">${v.name}${isMale(v) ? ' · 남성' : ''}${/enhanced|premium|고품질|향상/i.test(v.name) ? ' · 고음질' : ''}</option>`).join('');
  sel.value = voices.some(v => v.name === cur) ? cur : '';
  const hint = $('#voiceHint');
  if (hint) hint.textContent = voices.some(isMale) ? `남성 목소리 ${voices.filter(isMale).length}개 사용 가능` : '이 iPad에 한국어 남성 목소리가 없습니다. 아래 방법으로 내려받거나, 목소리 높낮이를 낮춰 보세요.';
}
// iOS 한국어 남성 음성 이름 (기기·버전에 따라 다름)
const MALE_RE = /minsu|민수|jian|지안|taemin|태민|eddy|에디|grandpa|할아버지|reed|리드|rocko|로코|남성|남자/i;
const isMale = v => MALE_RE.test(v.name);
const QUALITY = v => (/premium|프리미엄/i.test(v.name) ? 2 : /enhanced|향상|고품질/i.test(v.name) ? 1 : 0);
if (synth) { loadVoices(); synth.onvoiceschanged = loadVoices; }
function pickVoice() {
  if (!voices.length) loadVoices();
  const chosen = voices.find(v => v.name === S.voice); if (chosen) return chosen;
  const best = list => list.slice().sort((a, b) => QUALITY(b) - QUALITY(a))[0];
  if (S.gender === 'male') { const m = best(voices.filter(isMale)); if (m) return m; }
  return best(voices.filter(v => /yuna|유나/i.test(v.name))) || best(voices.filter(v => !isMale(v))) || voices[0] || null;
}
// 남성 목소리를 원하는데 기기에 없으면 높낮이를 낮춰서 보완
function voicePitch(v) {
  const base = 1 + (+S.pitch || 0);
  const auto = 0;
  return Math.max(0.5, Math.min(1.6, base + auto));
}
function speakable(t) {
  return t.replace(/[*_#`>]/g, '').replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').replace(/\s+/g, ' ').trim();
}
let speakSeq = 0;
/* Google Cloud 음성 합성 (자연스러운 AI 목소리) */
const GVOICES = [
  ['ko-KR-Chirp3-HD-Charon', '남성 · 차분한 집사 (기본)'], ['ko-KR-Chirp3-HD-Orus', '남성 · 낮고 단단한'], ['ko-KR-Chirp3-HD-Iapetus', '남성 · 또렷한'],
  ['ko-KR-Chirp3-HD-Fenrir', '남성 · 힘 있는'], ['ko-KR-Chirp3-HD-Algenib', '남성 · 거친'], ['ko-KR-Chirp3-HD-Alnilam', '남성 · 단호한'],
  ['ko-KR-Chirp3-HD-Enceladus', '남성 · 부드러운'], ['ko-KR-Chirp3-HD-Umbriel', '남성 · 편안한'], ['ko-KR-Chirp3-HD-Schedar', '남성 · 균형 잡힌'],
  ['ko-KR-Chirp3-HD-Puck', '남성 · 밝은'], ['ko-KR-Chirp3-HD-Kore', '여성 · 단정한'], ['ko-KR-Chirp3-HD-Aoede', '여성 · 경쾌한'],
  ['ko-KR-Chirp3-HD-Leda', '여성 · 젊은'], ['ko-KR-Chirp3-HD-Zephyr', '여성 · 밝은'], ['ko-KR-Neural2-C', '남성 · Neural2 (구형)'], ['ko-KR-Neural2-A', '여성 · Neural2 (구형)']
];
const ttsCache = new Map();
let ttsSrc = null, ttsAn = null, ttsData = null, ttsWarned = false;
async function gTTS(text) {
  const key = S.ttsVoice + '|' + (+S.rate || 1) + '|' + text;
  if (ttsCache.has(key)) return ttsCache.get(key);
  const body = rate => JSON.stringify({ input: { text }, voice: { languageCode: 'ko-KR', name: S.ttsVoice || GVOICES[0][0] }, audioConfig: Object.assign({ audioEncoding: 'MP3' }, rate !== 1 ? { speakingRate: rate } : {}) });
  const call = async rate => {
    const c = new AbortController(); const tm = setTimeout(() => c.abort(), 12000);
    try { return await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(S.ttsKey.trim()), { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(rate), signal: c.signal }); }
    finally { clearTimeout(tm); }
  };
  const rate = Math.round((+S.rate || 1) * 100) / 100;
  let r = await call(rate), j = await r.json().catch(() => ({}));
  if (r.status === 400 && rate !== 1 && !/key/i.test((j.error && j.error.message) || '')) { r = await call(1); j = await r.json().catch(() => ({})); } // 속도 조절을 지원하지 않는 목소리
  if (!r.ok || !j.audioContent) {
    const m = (j.error && j.error.message) || ('HTTP ' + r.status);
    throw new Error(r.status === 403 || r.status === 400 && /key/i.test(m) ? 'Google API 키를 확인해 주세요. (' + m.slice(0, 80) + ')' : '구글 음성 오류: ' + m.slice(0, 100));
  }
  const bin = atob(j.audioContent), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const a = audio();
  const buf = await new Promise((res, rej) => a.decodeAudioData(u8.buffer, res, rej));
  ttsCache.set(key, buf); if (ttsCache.size > 40) ttsCache.delete(ttsCache.keys().next().value);
  return buf;
}
function playBuf(buf, my) {
  return new Promise(res => {
    const a = audio();
    if (!ttsAn) { ttsAn = a.createAnalyser(); ttsAn.fftSize = 512; ttsData = new Uint8Array(ttsAn.fftSize); ttsAn.connect(master); }
    stopTTS();
    const src = a.createBufferSource(); src.buffer = buf; src.connect(ttsAn);
    ttsSrc = src;
    src.onended = () => { if (ttsSrc === src) ttsSrc = null; if (my === speakSeq) { Music.duck(false); if (state === 'speak') setState('idle'); } res(); };
    setState('speak'); Music.duck(true);
    src.start();
  });
}
function stopTTS() { if (ttsSrc) { const s2 = ttsSrc; ttsSrc = null; try { s2.onended = null; s2.stop(); } catch (e) {} } }
// 실제 음성 크기 (구글 음성 재생 중일 때만)
function ttsLevel() {
  if (!ttsSrc || !ttsAn) return -1;
  ttsAn.getByteTimeDomainData(ttsData);
  let sum = 0; for (let i = 0; i < ttsData.length; i++) { const v = (ttsData[i] - 128) / 128; sum += v * v; }
  return Math.min(1, Math.sqrt(sum / ttsData.length) * 4.5);
}
function sysSay(text, my) {
  if (!synth) return Promise.resolve();
  return new Promise(res => {
    synth.cancel();
    const u = new SpeechSynthesisUtterance(speakable(text));
    u.lang = 'ko-KR'; const v = pickVoice(); if (v) u.voice = v;
    u.rate = +S.rate || 1; u.pitch = voicePitch(v);
    let done = false;
    const fin = () => { if (done) return; done = true; clearTimeout(guard); if (my === speakSeq) { Music.duck(false); if (state === 'speak') setState('idle'); } res(); };
    u.onend = fin; u.onerror = fin;
    const guard = setTimeout(fin, 4000 + text.length * 180 / (+S.rate || 1));
    setState('speak'); Music.duck(true);
    synth.speak(u);
  });
}
async function say(text, opts = {}) {
  text = String(text || '').trim();
  if (!text) return;
  if (!opts.silentLog) log('jv', text);
  const my = ++speakSeq;
  stopTTS(); if (synth) synth.cancel();
  if (S.ttsKey && S.ttsKey.trim() && audio()) {
    try {
      const buf = await gTTS(speakable(text));
      if (my !== speakSeq) return;
      return await playBuf(buf, my);
    } catch (e) {
      if (my !== speakSeq) return;
      if (!ttsWarned) { ttsWarned = true; toast((e.message || '구글 음성 오류') + ' — 기본 목소리로 말합니다.', 6000); }
    }
  }
  return sysSay(text, my);
}
function hush() { speakSeq++; stopTTS(); if (synth) synth.cancel(); Music.duck(false); if (state === 'speak') setState('idle'); }

/* ───────────── 상태 ───────────── */
let state = 'idle', lastAct = Date.now();
const STATE_KO = { idle: '대기', listen: '듣는 중', think: '처리 중', speak: '응답 중' };
function setState(s) { state = s; $('#micBtn').classList.toggle('on', s === 'listen'); renderStatus(); }

/* ───────────── 음성 인식 ───────────── */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, recGuard = 0;
function listen() {
  lastAct = Date.now();
  audio();
  if (ringStop()) { say('알림을 껐습니다.'); return; }
  if (state === 'listen') { try { rec.stop(); } catch (e) {} return; }
  hush();
  if (!SR) { toast('이 기기에서는 음성 인식을 쓸 수 없어요. 입력창에 적어 주세요.'); $('#input').focus(); return; }
  let finalTxt = '', interim = '';
  try {
    rec = new SR();
    rec.lang = 'ko-KR'; rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
  } catch (e) { toast('음성 인식을 시작할 수 없어요.'); return; }
  rec.onresult = e => {
    let all = '';
    for (let i = 0; i < e.results.length; i++) all += e.results[i][0].transcript;
    const last = e.results[e.results.length - 1];
    if (last && last.isFinal) finalTxt = all; else interim = all;
    $('#input').value = all;
    clearTimeout(recGuard); recGuard = setTimeout(() => { try { rec.stop(); } catch (x) {} }, 2200);
  };
  rec.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('마이크·음성 인식 권한을 허용해 주세요. (설정 → Safari → 마이크)', 5000);
    else if (e.error === 'no-speech') toast('아무 말도 듣지 못했어요.');
    else if (e.error !== 'aborted') toast('음성 인식 오류: ' + e.error);
  };
  rec.onend = () => {
    clearTimeout(recGuard);
    restoreRoute();
    if (state === 'listen') setState('idle');
    const t = (finalTxt || interim).trim();
    $('#input').value = '';
    if (t) handle(t);
  };
  setSession('play-and-record');
  try { rec.start(); setState('listen'); chirp(true); recGuard = setTimeout(() => { try { rec.stop(); } catch (x) {} }, 9000); }
  catch (e) { restoreRoute(); toast('음성 인식을 시작할 수 없어요.'); }
}

/* ───────────── 한국어 숫자 정규화 ───────────── */
function sinoVal(str) {
  const D = { 영: 0, 공: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 륙: 6, 칠: 7, 팔: 8, 구: 9 };
  const U = { 십: 10, 백: 100, 천: 1000 };
  let total = 0, sec = 0, cur = 0, digits = '', allDigits = true;
  for (const ch of str) {
    if (ch in D) { cur = D[ch]; digits += D[ch]; }
    else if (ch in U) { allDigits = false; sec += (cur || 1) * U[ch]; cur = 0; }
    else if (ch === '만') { allDigits = false; total += ((sec + cur) || 1) * 10000; sec = 0; cur = 0; }
    else if (ch === '억') { allDigits = false; total += ((sec + cur) || 1) * 100000000; sec = 0; cur = 0; }
  }
  if (allDigits && digits.length > 1) return +digits; // "일이삼" 같은 숫자 나열
  return total + sec + cur;
}
const NAT1 = { 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 셋: 3, 석: 3, 네: 4, 넷: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9 };
const NAT10 = { 열: 10, 스물: 20, 스무: 20, 서른: 30, 마흔: 40, 쉰: 50 };
const OPW = '더하기|빼기|곱하기|나누기|곱해|나눠|플러스|마이너스';
function normNums(s) {
  // 고유어 수: "세 시", "열두 시", "한 시간", "다섯 번"
  s = s.replace(/(^|[\s\d]|오전|오후|아침|저녁|밤|새벽|낮|점심|내일|모레|매일)(열|스물|스무|서른|마흔|쉰)?\s?(한|하나|두|둘|세|셋|석|네|넷|다섯|여섯|일곱|여덟|아홉)?\s*(?=시간|시|개|살|명)/g,
    (m, pre, ten, one) => (ten || one) ? pre + ((NAT10[ten] || 0) + (NAT1[one] || 0)) : m);
  // 한자어 수: "삼십오 분", "오후 세 시 이십오 분", "삼 더하기 오"
  const hasOp = new RegExp(OPW).test(s);
  s = s.replace(new RegExp('(^|[\\s\\d+\\-*/(]|오전|오후|아침|저녁|밤|새벽|낮|내일|모레|매일)([영공일이삼사오육륙칠팔구십백천만억]+)(?=\\s*(?:시간|시|분|초|일|월|년|도|퍼센트|살|' + OPW + (hasOp ? '|$|[\\s?.!)])' : ')') + ')', 'g'),
    (m, pre, num) => pre + sinoVal(num));
  // 반 = 30
  s = s.replace(/(\d+)\s*시\s*반/g, '$1시 30분').replace(/(\d+)\s*시간\s*반/g, '$1시간 30분').replace(/(\d+)\s*분\s*반/g, '$1분 30초');
  s = s.replace(/(^|\s)반\s*시간/g, '$130분');
  return s;
}

/* ───────────── 시간 표현 ───────────── */
const DOW = ['일', '월', '화', '수', '목', '금', '토'];
const hasBatchim = ch => { const c = ch.charCodeAt(0) - 0xAC00; return c >= 0 && c < 11172 && c % 28 !== 0; };
function ampm(h, m) {
  const ap = h === 0 ? '밤' : h === 12 ? '낮' : h < 12 ? '오전' : '오후'; let h12 = h % 12; if (h12 === 0) h12 = 12;
  return `${ap} ${h12}시${m ? ' ' + m + '분' : ''}`;
}
function dayWord(d) {
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const d0 = new Date(d); d0.setHours(0, 0, 0, 0);
  const diff = Math.round((d0 - t0) / 86400000);
  if (diff === 0) return '오늘'; if (diff === 1) return '내일'; if (diff === 2) return '모레';
  return `${d0.getMonth() + 1}월 ${d0.getDate()}일`;
}
function durKo(ms) {
  let s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600); s -= h * 3600; const m = Math.floor(s / 60); s -= m * 60;
  return [h && h + '시간', m && m + '분', (s || (!h && !m)) && s + '초'].filter(Boolean).join(' ');
}
function clockFmt(ms, tenth) {
  const neg = ms < 0; ms = Math.abs(ms);
  const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return (neg ? '-' : '') + (h ? h + ':' + pad(m) : m) + ':' + pad(s) + (tenth ? '.' + Math.floor(ms % 1000 / 100) : '');
}

/* ───────────── 타이머 · 스톱워치 ───────────── */
let timers = LS.get('timers', []).filter(t => t.end > Date.now() - 60000); // {id,end,total,label}
const saveTimers = () => LS.set('timers', timers);
const sw = Object.assign({ start: 0, acc: 0, run: false, laps: [] }, LS.get('sw', {}));
if (!Array.isArray(sw.laps)) sw.laps = [];
const saveSw = () => LS.set('sw', sw);
const swElapsed = () => sw.acc + (sw.run ? Date.now() - sw.start : 0);
function parseDur(s) {
  let ms = 0, hit = false;
  const h = s.match(/(\d+(?:\.\d+)?)\s*시간/), m = s.match(/(\d+)\s*분/), sec = s.match(/(\d+)\s*초/);
  if (h) { ms += h[1] * 3600000; hit = true; }
  if (m) { ms += m[1] * 60000; hit = true; }
  if (sec) { ms += sec[1] * 1000; hit = true; }
  return hit ? ms : 0;
}

/* ───────────── 알람 ───────────── */
let alarms = LS.get('alarms', []); // {id, at, daily, h, m}
const saveAlarms = () => LS.set('alarms', alarms);
function parseAlarm(s) {
  const now = new Date();
  const daily = /매일|날마다|맨날/.test(s);
  const dayAdd = /모레/.test(s) ? 2 : /내일/.test(s) ? 1 : 0;
  const hasClock = /\d+\s*시(?!간)|\d{1,2}\s*:\s*\d{2}/.test(s);
  if (!hasClock && /(뒤|후|있다가)/.test(s)) {
    const ms = parseDur(s); if (ms > 0) return { at: Date.now() + ms, daily: false, rel: ms };
  }
  let h = null, m = 0, colon = false;
  let mm = s.match(/(\d{1,2})\s*:\s*(\d{2})/);
  if (mm) { h = +mm[1]; m = +mm[2]; colon = true; }
  else { mm = s.match(/(\d{1,2})\s*시(?!간)\s*(?:(\d{1,2})\s*분)?/); if (mm) { h = +mm[1]; m = mm[2] ? +mm[2] : 0; } }
  if (h === null) { const bad = s.match(/(\d+)\s*시(?!간)/); return { err: bad ? 'invalid' : 'notime' }; }
  if (h > 24 || m > 59) return { err: 'invalid' };
  const pm = /오후|저녁|밤/.test(s), am = /오전|아침|새벽/.test(s), noon = /낮|점심/.test(s);
  if (/밤/.test(s) && h === 12) h = 0;
  else if (pm && h < 12 && !(/밤/.test(s) && h <= 4)) h += 12;
  if (am && h === 12) h = 0;
  if (noon && h < 6) h += 12;
  if (h === 24) h = 0;
  const explicit = pm || am || noon || h === 0 || h > 12 || (colon && mm[1].length === 2 && mm[1][0] === '0');
  const at = new Date(now); at.setSeconds(0, 0); at.setDate(at.getDate() + dayAdd);
  if (!explicit) {
    if (dayAdd) { if (h >= 1 && h <= 4) h += 12; at.setHours(h, m); }
    else {
      const c = [h % 12, h % 12 + 12].map(hh => { const d = new Date(at); d.setHours(hh, m); if (d <= now) d.setDate(d.getDate() + 1); return d; });
      c.sort((a, b) => a - b); return { at: +c[0], daily, h: c[0].getHours(), m };
    }
  } else at.setHours(h, m);
  if (at <= now) at.setDate(at.getDate() + 1);
  return { at: +at, daily, h: at.getHours(), m };
}
function alarmText(a) {
  const d = new Date(a.at);
  return (a.daily ? '매일 ' : dayWord(d) + ' ') + ampm(d.getHours(), d.getMinutes());
}
function checkAlarms() {
  const now = Date.now();
  let changed = false;
  for (const a of alarms.slice()) {
    if (a.at > now) continue;
    const late = now - a.at;
    if (a.daily) { while (a.at <= now) a.at += 86400000; }
    else alarms = alarms.filter(x => x !== a);
    changed = true;
    if (late > 30 * 60000) { say(`${S.name}, 화면이 꺼져 있는 동안 ${ampm(new Date(now - late).getHours(), new Date(now - late).getMinutes())} 알람을 놓쳤습니다.`); }
    else fireAlarm(a);
  }
  if (changed) saveAlarms();
}
async function fireAlarm(a) {
  const d = new Date();
  log('sys', `⏰ 알람 ${ampm(d.getHours(), d.getMinutes())}`);
  const r = await ringStart('alarm', 'ALARM', 60000);
  if (r === 'replaced') return;
  const greet = d.getHours() < 11 ? '좋은 아침입니다. ' : '';
  say(`${S.name}, ${greet}${ampm(d.getHours(), d.getMinutes())}입니다. 알람 시간이에요.`);
}
function checkTimers() {
  const now = Date.now();
  const done = timers.filter(t => t.end <= now);
  if (!done.length) return;
  timers = timers.filter(t => t.end > now); saveTimers();
  done.forEach(async t => {
    log('sys', `⏱ 타이머 ${durKo(t.total)} 종료`);
    const r = await ringStart('timer', 'TIME UP', 8000);
    if (r === 'replaced') return;
    say(`${S.name}, ${durKo(t.total)} 타이머가 끝났습니다.`);
  });
}

/* ───────────── 계산기 ───────────── */
function calc(expr) {
  const tk = expr.match(/\d+(?:\.\d+)?|[-+*/^()]/g); if (!tk) throw 0;
  const out = [], ops = [], P = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 3, 'u': 4 };
  let prev = null;
  for (const t of tk) {
    if (/\d/.test(t)) out.push(+t);
    else if (t === '(') ops.push(t);
    else if (t === ')') { while (ops.length && ops[ops.length - 1] !== '(') out.push(ops.pop()); if (!ops.length) throw 0; ops.pop(); }
    else {
      let o = t;
      if (o === '-' && (prev === null || (/[-+*/^(]/.test(prev) && prev !== ')'))) o = 'u';
      while (ops.length) { const top = ops[ops.length - 1]; if (top === '(') break; if (P[top] > P[o] || (P[top] === P[o] && o !== '^' && o !== 'u')) out.push(ops.pop()); else break; }
      ops.push(o);
    }
    prev = t;
  }
  while (ops.length) { const o = ops.pop(); if (o === '(') throw 0; out.push(o); }
  const st = [];
  for (const x of out) {
    if (typeof x === 'number') { st.push(x); continue; }
    if (x === 'u') { if (!st.length) throw 0; st.push(-st.pop()); continue; }
    const b = st.pop(), a = st.pop(); if (a === undefined || b === undefined) throw 0;
    st.push(x === '+' ? a + b : x === '-' ? a - b : x === '*' ? a * b : x === '/' ? a / b : Math.pow(a, b));
  }
  if (st.length !== 1 || !isFinite(st[0])) throw 0;
  return st[0];
}
function tryCalc(s) {
  let e = s.replace(/더하기|플러스/g, '+').replace(/빼기|마이너스/g, '-').replace(/곱하기|곱해서|곱해|×/g, '*')
    .replace(/나누기|나눠서|나눠|나누면|÷/g, '/').replace(/의?\s*제곱/g, '^2').replace(/(\d)\s*[xX]\s*(\d)/g, '$1*$2')
    .replace(/,(?=\d{3})/g, '');
  const rest = e.replace(/[\d.+\-*/^()\s]/g, '').replace(/계산|해\s*줘|해봐|해|줘|얼마|이야|야|이지|지|몇|은|는|이|가|하면|을|를|과|와|입니까|일까|이에요|예요|인가요|인가|\?|=/g, '');
  if (/[가-힣a-z]/i.test(rest)) return null;
  const expr = e.replace(/[^\d.+\-*/^()]/g, '');
  if (!/\d/.test(expr) || !/\d\s*[-+*/^]|[-+*/^]\s*\(?\d/.test(expr) || !/[+*/^]|\d-\d|\)-/.test(expr)) return null;
  try {
    const v = calc(expr);
    const r = Math.round(v * 1e10) / 1e10;
    return { expr, v: r };
  } catch (x) { return { err: true }; }
}
function numKo(v) { return Math.abs(v) >= 1e15 ? v.toExponential(4) : v.toLocaleString('ko-KR', { maximumFractionDigits: 6 }); }

/* ───────────── 날씨 · 위치 ───────────── */
const WMO = { 0: '맑음', 1: '대체로 맑음', 2: '구름 조금', 3: '흐림', 45: '안개', 48: '짙은 안개', 51: '약한 이슬비', 53: '이슬비', 55: '강한 이슬비', 56: '어는 이슬비', 57: '어는 이슬비',
  61: '약한 비', 63: '비', 65: '강한 비', 66: '어는 비', 67: '어는 비', 71: '약한 눈', 73: '눈', 75: '많은 눈', 77: '싸락눈', 80: '소나기', 81: '소나기', 82: '강한 소나기', 85: '눈 소나기', 86: '강한 눈 소나기', 95: '뇌우', 96: '우박 뇌우', 99: '강한 우박 뇌우' };
let loc = LS.get('loc', null); // {lat,lon,name,src,ts}
let wx = null, wxTs = 0;
async function getJSON(url, ms = 9000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
async function geocode(name) {
  const j = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=ko&format=json`);
  const g = j.results && j.results[0]; if (!g) return null;
  return { lat: g.latitude, lon: g.longitude, name: g.name, src: 'city', ts: Date.now() };
}
function gps() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lon: p.coords.longitude }), () => res(null), { timeout: 10000, maximumAge: 600000, enableHighAccuracy: false });
  });
}
async function placeName(lat, lon) {
  try {
    const j = await getJSON(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=14&accept-language=ko`);
    const a = j.address || {};
    const big = a.city || a.province || a.state || '';
    const small = a.borough || a.city_district || a.county || a.town || a.suburb || a.village || '';
    return [big.replace(/특별시|광역시|특별자치시/, ''), small].filter(Boolean).join(' ') || j.name || '';
  } catch (e) { return ''; }
}
async function ensureLoc(force) {
  if (S.city) {
    if (!loc || loc.src !== 'city' || loc.q !== S.city) { const g = await geocode(S.city).catch(() => null); if (g) { g.q = S.city; loc = g; LS.set('loc', loc); } }
    if (loc && loc.src === 'city') return loc;
  }
  if (!force && loc && loc.src === 'gps' && Date.now() - loc.ts < 3600000) return loc;
  const p = await gps();
  if (p) { loc = { lat: p.lat, lon: p.lon, name: await placeName(p.lat, p.lon), src: 'gps', ts: Date.now() }; LS.set('loc', loc); return loc; }
  if (loc) return loc;
  try { const j = await getJSON('https://ipwho.is/?lang=ko'); if (j && j.success !== false) { loc = { lat: j.latitude, lon: j.longitude, name: j.city || '', src: 'ip', ts: Date.now() }; LS.set('loc', loc); return loc; } } catch (e) {}
  loc = { lat: 37.5665, lon: 126.978, name: '서울', src: 'default', ts: Date.now() };
  return loc;
}
async function fetchWx(l) {
  return getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${l.lat}&longitude=${l.lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day&hourly=temperature_2m,precipitation_probability,weather_code&forecast_hours=25&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=4&wind_speed_unit=ms`);
}
async function updateWx(force) {
  if (!force && wx && Date.now() - wxTs < 15 * 60000) return wx;
  try {
    const l = await ensureLoc();
    const j = await fetchWx(l);
    wx = j; wxTs = Date.now(); wx.place = l.name || '현재 위치';
    renderWx(); renderStatus();
    return wx;
  } catch (e) { $('#wDesc').textContent = '날씨 정보를 가져오지 못했습니다'; return null; }
}
function wxIcon(code, day) {
  const cloud = '<path class="drift" d="M18 44h28a10 10 0 0 0 0-20 14 14 0 0 0-26-3A11 11 0 0 0 18 44z" fill="rgba(0,0,0,.35)" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>';
  const sun = (x, y, r) => `<g class="spin" style="transform-origin:${x}px ${y}px"><circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="currentColor" stroke-width="2.4"/>${Array.from({ length: 8 }, (_, i) => { const a = i * Math.PI / 4; return `<line x1="${x + Math.cos(a) * (r + 4)}" y1="${y + Math.sin(a) * (r + 4)}" x2="${x + Math.cos(a) * (r + 9)}" y2="${y + Math.sin(a) * (r + 9)}" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`; }).join('')}</g>`;
  const moon = (x, y) => `<path d="M${x + 6} ${y - 13}a14 14 0 1 0 9 22 11 11 0 0 1-9-22z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>`;
  const drops = n => Array.from({ length: n }, (_, i) => `<line class="drop" style="animation-delay:${i * 0.3}s" x1="${22 + i * 9}" y1="48" x2="${19 + i * 9}" y2="56" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>`).join('');
  const flakes = Array.from({ length: 3 }, (_, i) => `<circle class="flake" style="animation-delay:${i * 0.7}s" cx="${22 + i * 10}" cy="50" r="2.2" fill="currentColor"/>`).join('');
  let g;
  if (code <= 1) g = day ? sun(32, 32, 11) : moon(30, 32);
  else if (code === 2) g = (day ? sun(24, 22, 8) : moon(22, 22)) + cloud;
  else if (code === 3) g = cloud;
  else if (code === 45 || code === 48) g = [24, 32, 40].map((y, i) => `<line class="drift" x1="${12 + i * 3}" y1="${y}" x2="${52 - i * 2}" y2="${y}" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`).join('');
  else if (code >= 71 && code <= 77 || code === 85 || code === 86) g = cloud + flakes;
  else if (code >= 95) g = cloud + '<polygon class="bolt" points="33,40 26,52 32,52 28,62 40,47 34,47 38,40" fill="currentColor"/>';
  else g = cloud + drops(code >= 63 && code !== 80 ? 4 : 3);
  return `<svg viewBox="0 0 64 64">${g}</svg>`;
}
function renderWx() {
  if (!wx) return;
  const c = wx.current, d = wx.daily;
  $('#wPlace').textContent = wx.place || '';
  $('#wTemp').textContent = Math.round(c.temperature_2m) + '°';
  $('#wDesc').textContent = WMO[c.weather_code] || '';
  $('#wIcon').innerHTML = wxIcon(c.weather_code, c.is_day !== 0);
  $('#wMeta').innerHTML = `체감 ${Math.round(c.apparent_temperature)}° · 습도 ${c.relative_humidity_2m}% · 바람 ${c.wind_speed_10m.toFixed(1)}m/s<br>오늘 ${Math.round(d.temperature_2m_min[0])}° / ${Math.round(d.temperature_2m_max[0])}° · 강수확률 ${d.precipitation_probability_max[0] ?? 0}%`;
  // 12시간 기온·강수 그래프
  const h = wx.hourly;
  if (h && h.time) {
    const cur = (c.time || '').slice(0, 13);
    let i0 = h.time.findIndex(t => t.slice(0, 13) === cur); if (i0 < 0) i0 = 0;
    const idx = Array.from({ length: 13 }, (_, k) => i0 + k).filter(i => i < h.time.length);
    const T = idx.map(i => h.temperature_2m[i]), P = idx.map(i => h.precipitation_probability[i] || 0);
    const lo = Math.min(...T) - 1, hi = Math.max(...T) + 1, X = k => k / (idx.length - 1) * 300, Y = v => 52 - (v - lo) / (hi - lo) * 44;
    const bars = P.map((p, k) => `<rect x="${X(k) - 6}" y="${60 - p * 0.55}" width="12" height="${p * 0.55}" fill="rgba(${RGB.join(',')},.18)"/>`).join('');
    const pts = T.map((v, k) => `${X(k).toFixed(1)},${Y(v).toFixed(1)}`).join(' ');
    const area = `0,60 ${pts} 300,60`;
    $('#wChart').innerHTML = `${bars}<polygon points="${area}" fill="rgba(${RGB.join(',')},.08)"/><polyline points="${pts}" fill="none" stroke="rgb(${RGB.join(',')})" stroke-width="2" vector-effect="non-scaling-stroke"/>` +
      T.map((v, k) => k % 3 === 0 ? `<circle cx="${X(k)}" cy="${Y(v)}" r="2.5" fill="rgb(${RGB.join(',')})" vector-effect="non-scaling-stroke"/>` : '').join('');
    $('#wHours').innerHTML = idx.filter((_, k) => k % 3 === 0).map((i, j) => `<span><b>${Math.round(h.temperature_2m[i])}°</b>${j === 0 ? '지금' : new Date(h.time[i]).getHours() + '시'}</span>`).join('');
  }
  $('#wDays').innerHTML = [1, 2, 3].map(i => {
    const dt = new Date(d.time[i] + 'T00:00');
    return `<div><b>${i === 1 ? '내일' : DOW[dt.getDay()] + '요일'}</b>${WMO[d.weather_code[i]] || ''}<br>${Math.round(d.temperature_2m_min[i])}° / ${Math.round(d.temperature_2m_max[i])}°</div>`;
  }).join('');
  renderTicker();
}
function wxSentence(j, day, place) {
  const d = j.daily;
  if (day === 0) {
    const c = j.current;
    let s = `현재 ${place ? place + '의 ' : ''}날씨는 ${WMO[c.weather_code] || '알 수 없음'}, 기온은 ${Math.round(c.temperature_2m)}도이고 체감 온도는 ${Math.round(c.apparent_temperature)}도입니다. 오늘 최저 ${Math.round(d.temperature_2m_min[0])}도, 최고 ${Math.round(d.temperature_2m_max[0])}도`;
    const p = d.precipitation_probability_max[0] ?? 0;
    s += p >= 50 ? `, 강수 확률이 ${p}퍼센트라 우산을 챙기시는 게 좋겠습니다.` : `이고, 강수 확률은 ${p}퍼센트입니다.`;
    return s;
  }
  const p = d.precipitation_probability_max[day] ?? 0;
  return `${day === 1 ? '내일' : '모레'} ${place ? place + '의 ' : ''}날씨는 ${WMO[d.weather_code[day]] || '알 수 없음'}, 최저 ${Math.round(d.temperature_2m_min[day])}도, 최고 ${Math.round(d.temperature_2m_max[day])}도, 강수 확률 ${p}퍼센트입니다.` + (p >= 50 ? ' 우산을 챙기세요.' : '');
}

/* ───────────── 위키백과 ───────────── */
async function wiki(q) {
  const tryQ = async query => {
    const j = await getJSON(`https://ko.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=1&prop=extracts&exintro=1&explaintext=1`);
    const pages = j.query && j.query.pages; if (!pages) return null;
    const p = Object.values(pages)[0]; if (!p || !p.extract) return null;
    let t = p.extract.replace(/\([^()]*\)/g, '').replace(/\([^()]*\)/g, '').replace(/\s+/g, ' ').replace(/\s+([.,])/g, '$1').trim();
    const sents = []; let buf = '';
    for (const ch of t) { buf += ch; if (/[.!?]/.test(ch) && buf.trim().length > 8) { sents.push(buf.trim()); buf = ''; if (sents.length >= 3) break; } }
    if (!sents.length && buf) sents.push(buf.trim());
    return { title: p.title, text: sents.join(' ') };
  };
  let r = await tryQ(q);
  if (!r && /[이가은는을를]$/.test(q)) r = await tryQ(q.slice(0, -1));
  return r;
}
function wikiQuery(s) {
  const m = s.replace(/[?？.!]+$/, '').trim().match(/^(.+?)\s*(?:에\s*대해서?|에\s*관해서?|에\s*대한\s*거)?\s*(?:좀\s*)?(?:알려\s*줘|알려\s*주세요|설명해\s*줘|설명해\s*주세요|말해\s*줘|이야기해\s*줘|뭐야|뭐지|뭔데|뭐예요|뭐에요|뭔가요|무엇인가요|무엇이야|이\s*뭐야|가\s*뭐야|누구야|누구지|누구예요|누구에요|누군가요|이란|란|란 뭐야|아니|알아)$/);
  if (!m) return null;
  let q = m[1].trim().replace(/\s*(이란|란|이|가|은|는)$/, x => /^(이|가)$/.test(x.trim()) ? x : '').trim();
  q = q.replace(/^(혹시|그럼|그러면|자비스|저기)\s*/, '');
  return q.length >= 1 ? q : null;
}

/* ───────────── Claude (선택) ───────────── */
let aiHist = [];
const AI_SYSTEM = `당신은 iPad에서 동작하는 음성 비서 "자비스(J.A.R.V.I.S)"입니다. 영화 속 AI 집사처럼 침착하고 정중하며 약간 재치 있는 말투로, 한국어 존댓말로 답합니다.
답은 소리 내어 읽히므로 마크다운, 목록 기호, 이모지, URL 없이 자연스러운 문장 2~4개로 짧게 말합니다. 숫자와 단위는 읽기 쉽게 씁니다.
당신은 이 대화에서 기기를 조작하거나 알람·타이머를 설정할 수 없습니다. 하지 않은 일을 했다고 말하지 말고, 그런 요청이면 사용자에게 "5분 타이머", "오후 3시 알람"처럼 직접 명령해 달라고 안내합니다.
모르는 것은 지어내지 말고 모른다고 말합니다.`;
async function askAI(text) {
  const now = new Date();
  const mems = LS.get('mem', []).map(m => '- ' + m.t).join('\n');
  const ctx = `[상황] 지금: ${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일 ${DOW[now.getDay()]}요일 ${ampm(now.getHours(), now.getMinutes())}` +
    (wx ? ` / 위치: ${wx.place || '알 수 없음'} / 날씨: ${WMO[wx.current.weather_code] || ''} ${Math.round(wx.current.temperature_2m)}도` : '') +
    ` / 사용자 호칭: ${S.name}` + (mems ? `\n[사용자가 기억해 달라고 한 것]\n${mems}` : '') + `\n\n${text}`;
  const msgs = aiHist.concat([{ role: 'user', content: ctx }]);
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': S.aiKey.trim(),
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({ model: S.aiModel || 'claude-opus-5-5', max_tokens: 2048, system: AI_SYSTEM, messages: msgs, output_config: { effort: 'low' }, fallbacks: 'default' })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    if (r.status === 401) throw new Error('API 키가 올바르지 않습니다. 설정에서 확인해 주세요.');
    if (r.status === 429) throw new Error('요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    throw new Error('AI 응답 오류: ' + msg);
  }
  if (j.stop_reason === 'refusal') return '죄송합니다, 그 질문에는 답해 드리기 어렵습니다.';
  const out = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join(' ').trim();
  aiHist.push({ role: 'user', content: text }, { role: 'assistant', content: out || '...' });
  if (aiHist.length > 12) aiHist = aiHist.slice(-12);
  return out || '죄송합니다, 답을 만들지 못했습니다.';
}

/* ───────────── 기억 ───────────── */
const getMem = () => LS.get('mem', []);
const setMem = m => LS.set('mem', m);
const STOP = new Set(['어디', '어디에', '어디야', '뭐야', '뭐였지', '뭐지', '뭐였더라', '언제', '언제야', '있어', '있지', '있더라', '알아', '기억나', '기억해', '내가', '나의', '내', '그', '좀', '혹시', '자비스']);
function keyWords(s) {
  return s.replace(/[?？.!,]/g, ' ').split(/\s+/).map(w => w.replace(/(은|는|이|가|을|를|에|에서|도|의|야|이야|지|였지|였더라|더라)$/, '')).filter(w => w.length >= 1 && !STOP.has(w) && !/^(이|그|저|좀|더|다|꼭|거|것|게|해|줘)$/.test(w));
}
function recall(s) {
  const mem = getMem(); if (!mem.length) return null;
  const kw = keyWords(s); if (!kw.length) return null;
  let best = null, score = 0;
  const need = Math.min(2, kw.length);
  for (const m of mem) { const sc = kw.filter(k => m.t.includes(k)).length; if (sc > score) { score = sc; best = m; } }
  return score >= need ? best : null;
}

/* ───────────── 인사 ───────────── */
function isBday(d = new Date()) {
  const m = (S.bday || '').match(/(\d{1,2})\D+(\d{1,2})/);
  return m && +m[1] === d.getMonth() + 1 && +m[2] === d.getDate();
}
function greeting() {
  const h = new Date().getHours();
  const g = h >= 5 && h < 11 ? '좋은 아침입니다' : h < 17 && h >= 11 ? '좋은 오후입니다' : h < 22 && h >= 17 ? '좋은 저녁입니다' : '늦은 시간이네요';
  return `${g}, ${S.name}.`;
}
function bdaySong() {
  const a = audio(); if (!a) return; let t = a.currentTime + 0.1;
  // 자작 축하 팡파레
  [[72, .18], [76, .18], [79, .18], [84, .5], [81, .2], [84, .7]].forEach(([n, d]) => { tone(440 * Math.pow(2, (n - 69) / 12), t, d + 0.25, 0.18, 'triangle'); t += d; });
}

/* ───────────── 명령 처리 ───────────── */
const CAPS = '시간과 날짜, 날씨, 알람, 타이머, 스톱워치, 계산, 기억하기, 위키백과 검색, 음악 재생, 화면 색 바꾸기, 재미있는 이야기를 할 수 있습니다.';
let lastFact = -1, lastReply = '', pending = null, lastMade = null;
const ask = (kind, msg) => { pending = { kind, until: Date.now() + 45000 }; return msg; };

/* 음악 서비스 (버튼을 눌러 앱/사이트에서 열기 — iPad는 웹앱이 다른 앱을 직접 조작할 수 없음) */
const SVC = {
  youtube: { name: '유튜브', re: /유튜브|유투브|youtube/i, url: q => q ? 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q) : 'https://www.youtube.com/' },
  melon: { name: '멜론', re: /멜론|melon/i, url: q => q ? 'https://www.melon.com/search/total/index.htm?q=' + encodeURIComponent(q) : 'https://www.melon.com/' },
  apple: { name: '애플 뮤직', re: /애플\s*뮤직|apple\s*music|애플뮤직/i, url: q => q ? 'https://music.apple.com/kr/search?term=' + encodeURIComponent(q) : 'https://music.apple.com/kr/' },
  spotify: { name: '스포티파이', re: /스포티파이|spotify/i, url: q => q ? 'https://open.spotify.com/search/' + encodeURIComponent(q) : 'https://open.spotify.com/' }
};
const PLAY_RE = /(틀어|재생|들려|플레이|듣고\s*싶|보여\s*줘|보고\s*싶|찾아\s*줘|검색|켜\s*줘|켜줘)/;
const MEDIA_RE = /(노래|음악|곡|앨범|뮤비|뮤직\s*비디오|영상|플레이리스트|플리|유튜브|유투브|멜론|애플\s*뮤직|스포티파이)/;
function mediaQuery(s0) {
  let q = s0;
  for (const k in SVC) q = q.replace(new RegExp('(' + SVC[k].re.source + ')\\s*(에서|으로|로|에)?', 'i'), ' ');
  q = q.replace(/(에서|으로|로)?\s*(좀\s*)?(틀어\s*줘|틀어\s*주세요|틀어\s*봐|틀어|재생해\s*줘|재생해|재생|들려\s*줘|들려\s*주세요|들려|플레이해\s*줘|플레이|듣고\s*싶어|듣고\s*싶다|보여\s*줘|보고\s*싶어|찾아\s*줘|검색해\s*줘|검색|켜\s*줘|켜줘)\s*[.!?]*$/, '')
    .replace(/(의\s*)?(노래|음악|곡)(들)?(\s*좀)?\s*$/, '').replace(/^(좀|그|아무)\s*/, '').replace(/\s*(좀|에서)$/, '').trim();
  return q;
}
function mediaReply(s0) {
  let svc = Object.keys(SVC).find(k => SVC[k].re.test(s0)) || S.musicSvc || 'youtube';
  const q = mediaQuery(s0);
  const sv = SVC[svc];
  logLink(sv.url(q), `▶ ${sv.name}에서 ${q ? '“' + q + '”' : ''} 열기`);
  setSrc('MEDIA : ' + sv.name.toUpperCase());
  return q ? `${sv.name}에서 ${q}${hasBatchim(q.slice(-1)) ? '을' : '를'} 찾았습니다. 화면의 재생 버튼을 눌러 주세요.` : `${sv.name}${hasBatchim(sv.name.slice(-1)) ? '을' : '를'} 열 준비가 됐습니다. 화면의 버튼을 눌러 주세요.`;
}

/* 같은 뜻의 여러 표현을 기본 명령으로 바꾸기 */
function canon(s) {
  s = s.replace(/스탑\s*워치|스톱\s*워치|스탑워치|초시계/g, '스톱워치').replace(/타이마|타이밍\s*맞춰/g, '타이머').replace(/알라무|알럼/g, '알람');
  const n = s.replace(/\s+/g, '');
  const dur = parseDur(s) > 0, clock = /\d+\s*시(?!간)|\d{1,2}\s*:\s*\d{2}/.test(s);
  if (/알림/.test(s) && !/타이머/.test(s) && (clock || /(맞춰|설정|해\s*줘|취소|목록|꺼|지워)/.test(s))) s = s.replace(/알림/g, '알람');
  if (clock && !/타이머|알람/.test(s) && /(알려|깨워|일어나|불러|말해|챙겨)/.test(n)) s += ' 알람';
  if (!clock && !/알람|타이머|스톱워치/.test(s) && /(일찍|아침에|내일)\s*(좀\s*)?깨워/.test(s)) s += ' 알람';
  if (dur && !clock && !/알람|타이머|스톱워치/.test(s) && /(재|세어|세\s*줘|세줘|카운트|기다|있다가|뒤|후|만|타이머|알려|불러|맞춰)/.test(n) && !/(전에|걸렸|지났|동안\s*뭐)/.test(n)) s += ' 타이머';
  if (!dur && !/스톱워치|타이머/.test(s) && /(시간|초|기록)\s*(좀\s*)?(재|측정|세)/.test(s)) s = '스톱워치 시작';
  if (/^(라면|컵라면)/.test(n) && !dur && /(타이머|재|세|맞춰|알려)/.test(n)) s = '4분 타이머';
  return s;
}
function fact() {
  const F = window.JV_FACTS || []; if (!F.length) return '';
  let i; do { i = Math.floor(Math.random() * F.length); } while (F.length > 1 && i === lastFact);
  lastFact = i; return F[i];
}
async function handle(raw) {
  lastAct = Date.now();
  const text = raw.trim(); if (!text) return;
  log('me', text); setSrc('');
  if (ringStop()) { if (/^(그만|꺼|끄|멈춰|정지|알았어|일어났어|오케이|확인|됐어)/.test(text.replace(/\s/g, ''))) return say('알림을 껐습니다.'); }
  setState('think');
  try {
    const reply = await route(text);
    if (state === 'think') setState('idle');
    if (reply) { lastReply = reply; await say(reply); }
  } catch (e) {
    if (state === 'think') setState('idle');
    say(e && e.message ? e.message : '처리 중 문제가 생겼습니다.');
  }
}

async function route(raw) {
  const s0 = raw.replace(/^(자비스|jarvis|헤이 자비스|야 자비스)[,\s]*/i, '').trim();
  let s = normNums(s0);
  let n = s.replace(/\s+/g, '');

  if (!n) return `네, ${S.name}. 말씀하세요.`;

  // 직전에 물어본 것에 대한 대답 ("몇 분으로 할까요?" → "5분")
  if (pending) {
    const pk = pending.kind, alive = Date.now() < pending.until; pending = null;
    if (alive && pk === 'timer' && parseDur(s) && !/알람/.test(s)) return route(s + ' 타이머');
    if (alive && pk === 'alarm' && /\d/.test(s) && !/타이머/.test(s)) return route(s + ' 알람');
    if (alive && pk === 'media' && !/^(아니|취소|됐어|그만)/.test(n)) return mediaReply(s0 + ' 틀어줘');
  }
  s = canon(s); n = s.replace(/\s+/g, '');

  // 다시 말하기
  if (/^(다시\s*말해|뭐라고|못\s*들었|한\s*번\s*더\s*말|방금\s*뭐라)/.test(s)) return lastReply || '아직 드린 말씀이 없습니다.';
  // 방금 만든 것 취소
  if (/^(취소|취소해|취소해줘|방금\s*거\s*취소|그거\s*취소|없던\s*걸로)/.test(n) && lastMade && Date.now() - lastMade.ts < 15 * 60000) {
    const lm = lastMade; lastMade = null;
    if (lm.kind === 'timer') { timers = timers.filter(t => t.id !== lm.id); saveTimers(); renderPlates(); return '방금 맞춘 타이머를 취소했습니다.'; }
    if (lm.kind === 'alarm') { alarms = alarms.filter(a => a.id !== lm.id); saveAlarms(); renderPlates(); return '방금 맞춘 알람을 취소했습니다.'; }
  }
  // 남은 시간 (타이머 우선, 없으면 다음 알람)
  if (/(얼마나|몇\s*분|몇\s*초|몇\s*시간)\s*(더\s*)?남/.test(s) && !/\d+\s*월/.test(s) && !/타이머|알람/.test(s)) {
    if (timers.length) s += ' 타이머'; else if (alarms.length) { const a = alarms.slice().sort((x, y) => x.at - y.at)[0]; return `${alarmText(a)} 알람까지 ${durKo(Math.round((a.at - Date.now()) / 60000) * 60000)} 남았습니다.`; }
    n = s.replace(/\s+/g, '');
  }

  // 멈춤
  if (/^(그만|조용|쉿|닥쳐|멈춰|스톱|됐어)/.test(n) && !/타이머|스톱워치|알람|음악|노래/.test(n) && !(sw.run && /^(멈춰|스톱|정지)/.test(n))) { hush(); if (Music.on) { Music.stop(); renderStatus(); return '음악을 껐습니다.'; } return ''; }

  // 호칭
  let m = s.match(/(?:나를|날|저를|절|나를\s*앞으로|앞으로\s*나를)\s*(.+?)\s*(?:이?라고|으로|로)\s*불러/);
  if (m) { S.name = m[1].trim(); saveS(); return `알겠습니다. 앞으로 ${S.name}라고 부르겠습니다.`; }
  if (/내\s*이름\s*(뭐|알아|기억)/.test(s)) return `${S.name}이라고 부르고 있습니다.`;

  // 생일
  m = s.match(/생일[은이]?\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
  if (m && !/언제|몇/.test(s)) {
    const mo = +m[1], da = +m[2];
    if (mo < 1 || mo > 12 || da < 1 || da > 31) return '날짜가 올바르지 않습니다.';
    S.bday = pad(mo) + '-' + pad(da); saveS();
    return `${mo}월 ${da}일, 생일로 기억해 두겠습니다.` + (isBday() ? ' 마침 오늘이네요. 생일 축하드립니다!' : '');
  }
  if (/생일/.test(s) && /언제|몇/.test(s) && /내|나/.test(s)) {
    if (!S.bday) return '아직 생일을 모릅니다. "내 생일은 5월 29일이야"라고 알려 주세요.';
    const [mo, da] = S.bday.split('-').map(Number); return `${S.name}의 생일은 ${mo}월 ${da}일입니다.`;
  }

  // 기억
  if (/(뭐|무엇|뭘)\s*(을|를)?\s*기억(하고|해|하는)|기억(한|하는)\s*(거|것)|기억\s*목록/.test(s)) {
    const mem = getMem(); if (!mem.length) return '아직 기억하고 있는 것이 없습니다.';
    return `${mem.length}개를 기억하고 있습니다. ` + mem.slice(-5).map(x => x.t).join('. ') + '.';
  }
  if (/기억/.test(s) && /(전부|모두|다)\s*(지워|잊어|삭제)/.test(s)) { setMem([]); return '기억을 모두 지웠습니다.'; }
  m = s0.match(/^(.+?)\s*(잊어\s*버려|잊어버려|잊어|지워\s*줘|지워|삭제해\s*줘|삭제해)\s*[.!]?$/);
  if (m && !/알람|타이머|스톱워치|기록/.test(m[1])) {
    const kw = keyWords(m[1].replace(/기억|에\s*대한|관련/g, ''));
    const mem = getMem(); if (!kw.length) return '무엇을 잊을까요?';
    const keep = mem.filter(x => !(kw.every(k => x.t.includes(k)) || kw.some(k => k.length >= 2 && x.t.includes(k))));
    if (keep.length === mem.length) return '그런 기억은 없습니다.';
    setMem(keep); return `${mem.length - keep.length}개의 기억을 지웠습니다.`;
  }
  m = s0.match(/^(?:기억해\s*(?:줘|둬|놔)?[:\s,]+)(.+)$/) || s0.match(/^(.+?)\s*(?:꼭\s*)?기억해\s*(?:줘|둬|놔|주세요|두세요)?\s*[.!]?$/);
  if (m && m[1]) {
    let t = m[1].trim().replace(/(다|야|요)고$/, '$1').replace(/라고$/, '').replace(/[,\s]+$/, '');
    if (t.length < 2) return '무엇을 기억할까요?';
    const mem = getMem(); mem.push({ t, ts: Date.now() }); if (mem.length > 200) mem.shift(); setMem(mem);
    return `기억했습니다. "${t}"`;
  }

  // 알람
  if (/알람|깨워/.test(n)) {
    if (/(취소|꺼|끄|삭제|지워|없애|해제)/.test(n)) {
      if (!alarms.length) return '설정된 알람이 없습니다.';
      if (/(전부|모두|다)/.test(n) && !/\d/.test(n)) { alarms = []; saveAlarms(); return '알람을 모두 취소했습니다.'; }
      const p = /\d/.test(s) ? parseAlarm(s) : null;
      if (p && !p.err) {
        const hh = new Date(p.at).getHours(), mi = new Date(p.at).getMinutes();
        const hit = alarms.filter(a => { const d = new Date(a.at); return d.getMinutes() === mi && (d.getHours() === hh || d.getHours() % 12 === hh % 12); });
        if (!hit.length) return `${ampm(hh, mi)} 알람은 없습니다.`;
        alarms = alarms.filter(a => !hit.includes(a)); saveAlarms(); return `${alarmText(hit[0])} 알람을 취소했습니다.`;
      }
      if (alarms.length === 1) { const a = alarms[0]; alarms = []; saveAlarms(); return `${alarmText(a)} 알람을 취소했습니다.`; }
      return `알람이 ${alarms.length}개 있습니다. "7시 알람 취소"처럼 시간을 말하거나 "알람 전부 취소"라고 말해 주세요.`;
    }
    const wantsList = /(목록|뭐|몇\s*개|몇개|있어|있나|언제|확인|알려줘)/.test(n) && !/\d+시|\d+:\d|\d+분(뒤|후)/.test(n);
    if (wantsList) {
      if (!alarms.length) return '설정된 알람이 없습니다.';
      const list = alarms.slice().sort((a, b) => a.at - b.at);
      return `알람이 ${list.length}개 있습니다. ` + list.map(alarmText).join(', ') + '.';
    }
    const p = parseAlarm(s);
    if (p.err === 'invalid') return '시간이 올바르지 않습니다. 예를 들어 "오후 3시 25분에 알람"처럼 말씀해 주세요.';
    if (p.err) return ask('alarm', '몇 시에 맞출까요?');
    if (alarms.some(a => Math.abs(a.at - p.at) < 30000)) return `${alarmText(alarms.find(a => Math.abs(a.at - p.at) < 30000))} 알람은 이미 있습니다.`;
    if (alarms.length >= 20) return '알람은 20개까지 맞출 수 있습니다.';
    const a = { id: Date.now(), at: p.at, daily: p.daily };
    alarms.push(a); saveAlarms(); renderPlates(); lastMade = { kind: 'alarm', id: a.id, ts: Date.now() };
    const left = durKo(Math.round((p.at - Date.now()) / 60000) * 60000 || 60000);
    return `${p.rel ? durKo(p.rel) + ' 뒤, ' : ''}${alarmText(a)}에 알람을 맞췄습니다.` + (p.daily || p.rel ? '' : ` ${left} 남았습니다.`) + (keepAwakeHint() ? ' 알람이 울리려면 이 화면을 켜 두셔야 합니다.' : '');
  }

  // 타이머
  if (/타이머/.test(n) || (/(뒤|후|있다가)에?(알려|말해|불러|깨워)/.test(n) && parseDur(s))) {
    if (/(취소|꺼|끄|삭제|중지|멈춰|정지|없애)/.test(n)) {
      if (!timers.length) return '실행 중인 타이머가 없습니다.';
      const c = timers.length; timers = []; saveTimers(); renderPlates(); return c > 1 ? `타이머 ${c}개를 모두 취소했습니다.` : '타이머를 취소했습니다.';
    }
    if (/(남|얼마|몇\s*분|확인)/.test(n) && !parseDur(s)) {
      if (!timers.length) return '실행 중인 타이머가 없습니다.';
      return timers.slice().sort((a, b) => a.end - b.end).map(t => `${durKo(t.total)} 타이머는 ${durKo(t.end - Date.now())} 남았습니다`).join('. ') + '.';
    }
    const ms = parseDur(s);
    if (!ms) return ask('timer', '몇 분으로 맞출까요?');
    if (ms > 24 * 3600000) return '타이머는 24시간까지 맞출 수 있습니다.';
    const tid = Date.now(); timers.push({ id: tid, end: Date.now() + ms, total: ms }); saveTimers(); renderPlates(); lastMade = { kind: 'timer', id: tid, ts: Date.now() };
    return `${durKo(ms)} 타이머를 시작합니다.`;
  }

  // 스톱워치
  if (/스톱워치|스탑워치|측정|초시계/.test(n) || (sw.run || sw.acc) && /^(정지|멈춰|스톱|계속|다시시작|재개|초기화|리셋|몇초|얼마나|기록)/.test(n)) {
    if (/(초기화|리셋|리셋해|지워|끝내|종료)/.test(n)) { const e = swElapsed(); sw.run = false; sw.acc = 0; sw.laps = []; saveSw(); renderPlates(); return e ? `스톱워치를 초기화했습니다. 기록은 ${durKo(e)}였습니다.` : '스톱워치를 초기화했습니다.'; }
    if (/(정지|멈춰|스톱|일시|그만|중지)/.test(n) && !/시작/.test(n)) {
      if (!sw.run) return sw.acc ? `이미 멈춰 있습니다. 기록은 ${durKo(sw.acc)}입니다.` : '스톱워치가 실행 중이 아닙니다.';
      sw.acc = swElapsed(); sw.run = false; saveSw(); renderPlates(); return `정지. ${durKo(sw.acc)}입니다.`;
    }
    if (/(계속|재개|다시시작|이어)/.test(n)) { if (sw.run) return '이미 측정 중입니다.'; sw.start = Date.now(); sw.run = true; saveSw(); return '측정을 이어서 합니다.'; }
    if (/(몇초|얼마나|기록|확인|지났)/.test(n)) { const e = swElapsed(); return e ? `${durKo(e)} 지났습니다.` : '측정한 기록이 없습니다.'; }
    sw.acc = 0; sw.start = Date.now(); sw.run = true; saveSw(); renderPlates(); return '측정을 시작합니다.';
  }

  // 시간 · 날짜
  const now = new Date();
  if (/몇\s*시|시간\s*(알려|좀|몇)|지금\s*시간|현재\s*시각|몇시야/.test(s) && !/몇\s*시간/.test(s.replace(/지금\s*시간/, ''))) return `지금은 ${ampm(now.getHours(), now.getMinutes())}입니다.`;
  m = s.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일\s*(까지|까진|은|이)?\s*(며칠|몇\s*일|얼마)\s*남/);
  if (m) {
    const tg = new Date(now.getFullYear(), +m[1] - 1, +m[2]); const t0 = new Date(now); t0.setHours(0, 0, 0, 0);
    if (tg < t0) tg.setFullYear(tg.getFullYear() + 1);
    const dd = Math.round((tg - t0) / 86400000);
    return dd === 0 ? '바로 오늘입니다.' : `${tg.getMonth() + 1}월 ${tg.getDate()}일까지 ${dd}일 남았습니다.`;
  }

  if (/며칠|몇\s*일|날짜|무슨\s*요일|몇\s*요일|요일/.test(s) && !/생일/.test(s)) {
    const t = /내일/.test(s) ? 1 : /모레/.test(s) ? 2 : /어제/.test(s) ? -1 : 0;
    const d = new Date(now); d.setDate(d.getDate() + t);
    const w = ['오늘은', '내일은', '모레는'][t] || '어제는';
    return `${w} ${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일입니다.`;
  }
  // 날씨
  if (/날씨|기온|온도|비\s*와|비\s*오|눈\s*와|눈\s*오|우산|덥|추워|춥|미세먼지/.test(s) && !/(바꿔|색)/.test(s)) {
    if (/미세먼지/.test(s)) return '미세먼지 정보는 아직 지원하지 않습니다. 날씨는 알려 드릴 수 있습니다.';
    const day = /모레/.test(s) ? 2 : /내일/.test(s) ? 1 : 0;
    const cm = s.match(/^(.+?)\s*(?:의\s*)?(?:오늘\s*|내일\s*|모레\s*)?(?:날씨|기온)/);
    let city = cm && cm[1].replace(/(오늘|내일|모레|지금|현재|여기|우리\s*동네|요즘|이번\s*주)/g, '').trim();
    if (city && city.length >= 2 && !/^(그럼|혹시|자비스)$/.test(city)) {
      const g = await geocode(city).catch(() => null);
      if (!g) return `${city}의 위치를 찾지 못했습니다.`;
      const j = await fetchWx(g); return wxSentence(j, day, g.name);
    }
    const j = await updateWx(true);
    if (!j) return '날씨 정보를 가져오지 못했습니다. 인터넷 연결을 확인해 주세요.';
    return wxSentence(j, day, j.place);
  }
  if (/(여기|내|현재)\s*(위치|어디)/.test(s) || /여기\s*어디/.test(s)) {
    const l = await ensureLoc(true); return l && l.name ? `현재 위치는 ${l.name} 근처입니다.` : '위치를 확인하지 못했습니다.';
  }

  // 계산
  const c = tryCalc(s);
  if (c) {
    if (c.err) return '계산식을 이해하지 못했습니다.';
    const shown = c.expr.replace(/\*/g, '×').replace(/\//g, '÷');
    setSrc('CALC : ' + shown);
    return `${numKo(c.v)}입니다.`;
  }

  // 색상
  if (!/(유튜브|유투브|멜론|애플\s*뮤직|스포티파이)/.test(s) && (/(색|컬러|테마).*(바꿔|변경|해줘|로)|(빨간|빨강|파란|파랑|하늘|초록|녹색|노란|노랑|금색|골드|보라|주황|분홍|핑크|하얀|흰|아이언맨|기본)\s*(색|으로|컬러)/.test(s))) {
    const map = [[/빨간|빨강|레드|아이언맨/, 'red'], [/파란|파랑|하늘|시안|기본/, 'cyan'], [/초록|녹색|그린/, 'green'], [/노란|노랑|금색|골드/, 'gold'], [/보라|퍼플/, 'purple'], [/주황|오렌지/, 'orange'], [/분홍|핑크/, 'pink'], [/하얀|흰|화이트/, 'white']];
    const hit = map.find(([r]) => r.test(s));
    if (!hit) return '빨강, 파랑, 초록, 금색, 보라, 주황, 분홍, 흰색 중에서 골라 주세요.';
    applyColor(hit[1]); saveS(); return '디스플레이 색상을 변경했습니다.';
  }

  // 음악 서비스 기본값 바꾸기
  m = s.match(/(유튜브|유투브|멜론|애플\s*뮤직|스포티파이).*(기본|으로\s*(바꿔|설정|해))/);
  if (m && /(기본|음악\s*(앱|서비스))/.test(s)) {
    const k = Object.keys(SVC).find(x => SVC[x].re.test(m[1])); S.musicSvc = k; saveS();
    return `이제 노래는 ${SVC[k].name}에서 찾겠습니다.`;
  }
  // 외부 음악·영상 (유튜브·멜론 등)
  if (PLAY_RE.test(n) && MEDIA_RE.test(s) && !/(꺼|끄|멈춰|정지|그만|중지|스톱|크게|작게|키워|줄여|볼륨)/.test(n)) {
    const svcNamed = Object.keys(SVC).some(k => SVC[k].re.test(s0));
    const q = mediaQuery(s0);
    if (q || svcNamed) return mediaReply(s0);
    if (/^(다른|아무|그냥)?\s*(노래|음악)/.test(s) && /(찾아|검색)/.test(n)) return ask('media', '어떤 노래를 찾을까요?');
  }
  // 음악 (자비스 자체 배경음악)
  if (/음악|노래|bgm|브금/i.test(n)) {
    if (/(꺼|끄|멈춰|정지|그만|중지|스톱)/.test(n)) { if (!Music.on) return '음악이 재생 중이 아닙니다.'; Music.stop(); renderStatus(); return '음악을 껐습니다.'; }
    if (/(크게|키워|올려|높여)/.test(n)) { if (!Music.on) Music.start(); return `음악 볼륨 ${Music.volume(0.15)}퍼센트.`; }
    if (/(작게|줄여|낮춰|내려)/.test(n)) { if (!Music.on) return '음악이 재생 중이 아닙니다.'; return `음악 볼륨 ${Music.volume(-0.15)}퍼센트.`; }
    Music.start(); renderStatus(); return '음악을 재생합니다.';
  }
  if (/볼륨|소리/.test(n) && /(크게|키워|올려|높여|작게|줄여|낮춰|내려)/.test(n)) {
    if (Music.on) return `음악 볼륨 ${Music.volume(/(크게|키워|올려|높여)/.test(n) ? 0.15 : -0.15)}퍼센트.`;
    return 'iPad의 전체 볼륨은 웹앱에서 바꿀 수 없습니다. 옆면의 볼륨 버튼을 눌러 주세요.';
  }

  // 목소리
  if (/목소리|음성/.test(n) && /(바꿔|변경|해줘|로)/.test(n) && !/인식/.test(n)) {
    const want = /남자|남성|아저씨|굵은|낮은/.test(n) ? 'male' : /여자|여성|원래|기본/.test(n) ? 'female' : (S.gender === 'male' ? 'female' : 'male');
    S.gender = want; S.voice = ''; saveS(); loadVoices();
    const v = pickVoice();
    if (S.ttsKey) { S.ttsVoice = want === 'male' ? 'ko-KR-Chirp3-HD-Charon' : 'ko-KR-Chirp3-HD-Kore'; saveS(); return want === 'male' ? '남성 목소리로 바꿨습니다. 어떠십니까?' : '여성 목소리로 바꿨습니다.'; }
    if (want === 'male' && !(v && isMale(v))) return '이 iPad에는 한국어 남성 목소리가 없습니다. 설정에서 구글 AI 목소리를 연결하시면 훨씬 자연스러운 남성 목소리로 말할 수 있습니다.';
    return want === 'male' ? '남성 목소리로 바꿨습니다. 어떠십니까?' : '여성 목소리로 바꿨습니다.';
  }
  // 화면
  if (/인트로|부팅/.test(n)) { intro(); return ''; }
  if (/화면/.test(n) && /(켜둬|켜놔|켜\s*둬|유지|꺼지지)/.test(n)) { S.wake = true; saveS(); await wake(); return wakeLock ? '화면이 꺼지지 않도록 유지합니다.' : '이 기기에서는 화면 유지 기능을 쓸 수 없습니다. 설정 → 디스플레이 및 밝기 → 자동 잠금을 "안 함"으로 바꿔 주세요.'; }
  if (/화면/.test(n) && /(꺼져도|꺼도|유지\s*해제|유지끄)/.test(n)) { S.wake = false; saveS(); releaseWake(); return '화면 유지를 해제했습니다.'; }
  if (/배터리|충전/.test(n)) return 'iPad의 웹앱에서는 배터리 정보를 읽을 수 없습니다. 제어 센터에서 확인해 주세요.';
  if (/(꺼|종료|재시작|재부팅)/.test(n) && /(컴퓨터|아이패드|기기|시스템)/.test(n)) return '웹앱에서는 iPad를 끄거나 다시 시작할 수 없습니다. 옆면 버튼을 길게 눌러 주세요.';
  if (/(유튜브|네이버|카카오|인스타|지도|카메라|사진|설정)\s*(앱)?\s*(열어|켜|실행)/.test(s)) return 'iPad에서는 웹앱이 다른 앱을 직접 열 수 없습니다. "시리야, 유튜브 열어"처럼 Siri에게 부탁해 주세요.';

  // 잡담 · 인사
  if (/심심|재미있는|재밌는|아무\s*얘기|아무\s*이야기|상식|신기한|흥미로운/.test(s)) return fact();
  if (/^(안녕|하이|헬로|좋은\s*(아침|저녁|오후)|반가워)/.test(s)) return greeting() + ' 무엇을 도와드릴까요?';
  if (/고마워|감사|땡큐|수고했어|잘했어/.test(n)) return ['천만에요.', '언제든지요.', `도움이 되어 기쁩니다, ${S.name}.`][Math.floor(Math.random() * 3)];
  if (/(넌|너는|당신은|너)\s*(누구|뭐야|정체)|이름이?\s*뭐/.test(s)) return '저는 자비스입니다. 이 iPad에서 동작하는 개인 비서예요.';
  if (/뭐\s*할\s*수\s*있|무엇을\s*할\s*수|기능|도움말|사용법|명령어/.test(s)) return CAPS + ' 자세한 목록은 물음표 버튼을 눌러 보세요.';
  if (/(잘\s*지내|기분\s*어때|괜찮아\?|컨디션)/.test(s)) return `모든 시스템 정상입니다, ${S.name}. 물어봐 주셔서 감사합니다.`;
  if (/사랑해|좋아해/.test(n)) return '영광입니다. 저도 최선을 다해 모시겠습니다.';
  if (/잘\s*자|굿\s*나잇|잘게/.test(s)) return `편히 주무세요, ${S.name}. 알람이 필요하면 말씀해 주세요.`;
  if (/(농담|개그|웃긴)/.test(s)) return ['프로그래머가 숲에 가면 길을 잃는 이유는, 트리에서 버그를 찾다가 그렇습니다.', '세상에서 가장 차가운 바다는 썰렁해입니다.', '왕이 넘어지면 킹콩입니다.'][Math.floor(Math.random() * 3)];

  // 기억에서 찾기
  if (/(어디|뭐였|뭐지|언제|누구|뭐더라|알아|기억나|\?)/.test(s)) {
    const r = recall(s); if (r) return `기억하기로는, ${r.t}.`;
  }

  // AI
  if (S.aiKey && S.aiKey.trim()) {
    setSrc('AI CORE : ' + (S.aiModel || '').toUpperCase());
    return await askAI(s0);
  }

  // 위키백과
  const q = wikiQuery(s0) || (/[?？]$/.test(s0) ? s0.replace(/[?？]+$/, '') : null);
  if (q) {
    const w = await wiki(q).catch(() => null);
    if (w && w.text) { setSrc('WIKIPEDIA : ' + w.title); return w.text; }
    return `"${q}"에 대한 정보를 찾지 못했습니다.`;
  }
  return '죄송합니다, 아직 그 말은 이해하지 못했습니다. "뭐 할 수 있어"라고 물어보시거나, 설정에서 AI를 연결해 보세요.';
}

/* ───────────── 화면 유지 ───────────── */
let wakeLock = null;
async function wake() {
  if (!S.wake || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; renderStatus(); }); } catch (e) { wakeLock = null; }
  renderStatus();
}
function releaseWake() { if (wakeLock) wakeLock.release().catch(() => {}); wakeLock = null; renderStatus(); }
const keepAwakeHint = () => !wakeLock;

/* ───────────── 렌더링 ───────────── */
function renderStatus() {
  const items = [
    ['', STATE_KO[state] || state, true],
    ['AI', S.aiKey ? 'CLAUDE' : 'LOCAL'],
    ['VOICE', S.ttsKey ? 'GOOGLE' : 'DEVICE'],
    ['MIC', SR ? 'READY' : 'TEXT'],
    ['SCREEN', wakeLock ? 'LOCK ON' : 'AUTO'],
    ['LOC', loc ? (loc.name || 'OK') : '...'],
    ['MEM', String(getMem().length)]
  ];
  $('#chips').innerHTML = items.map(([a, b, live]) => `<span class="chip${live ? ' live' : ''}">${a}<b>${b}</b></span>`).join('');
  const mb = $('#qMusic'); if (mb) { mb.classList.toggle('on', Music.on); mb.textContent = Music.on ? '❚❚ 배경음악' : '▶ 배경음악'; }
}
let plateSig = '';
function renderPlates() {
  const tl = timers.slice().sort((a, b) => a.end - b.end), al = alarms.slice().sort((a, b) => a.at - b.at).slice(0, 4);
  const sig = (ring ? 'R' + ring.kind : '') + '|' + tl.map(t => t.id).join(',') + '|' + al.map(a => a.id + ':' + a.at).join(',');
  const pl = $('#plates');
  if (sig !== plateSig) {
    plateSig = sig;
    const out = [];
    if (ring) out.push(`<div class="plate ring" data-act="ring"><span>${ring.kind === 'alarm' ? '⏰ ALARM' : '⏱ TIME UP'}</span><b>탭해서 끄기</b></div>`);
    tl.forEach(t => out.push(`<div class="plate" data-tid="${t.id}"><span>TIMER ${durKo(t.total)}</span><div class="pb"><b data-time></b><button type="button" data-act="tplus" data-id="${t.id}" aria-label="1분 추가">+1</button><button type="button" data-act="tdel" data-id="${t.id}" aria-label="취소">✕</button></div><i class="bar"></i></div>`));
    al.forEach(a => out.push(`<div class="plate"><span>ALARM</span><div class="pb"><b style="font-size:14px">${alarmText(a)}</b><button type="button" data-act="adel" data-id="${a.id}" aria-label="알람 삭제">✕</button></div></div>`));
    pl.innerHTML = out.join('');
  }
  tl.forEach(t => {
    const el = pl.querySelector(`[data-tid="${t.id}"]`); if (!el) return;
    el.querySelector('[data-time]').textContent = clockFmt(t.end - Date.now() + 999);
    el.querySelector('.bar').style.width = (100 * Math.max(0, (t.end - Date.now()) / t.total)).toFixed(1) + '%';
  });
  renderSw();
}
function renderSw() {
  const e = swElapsed();
  $('#swTime').textContent = clockFmt(e, true);
  const go = $('#swGo'); go.textContent = sw.run ? '❚❚ 정지' : (e ? '▶ 계속' : '▶ 시작'); go.classList.toggle('on', sw.run);
  const lh = sw.laps.map((l, i) => `<div><span>랩 ${i + 1}</span><span>+${clockFmt(l - (sw.laps[i - 1] || 0), true)}</span><span>${clockFmt(l, true)}</span></div>`).reverse().join('');
  const lp = $('#swLaps'); if (lp._h !== lh) { lp.innerHTML = lh; lp._h = lh; }
}
let calKey = '';
function renderCal(d) {
  const key = d.toDateString() + S.bday; if (key === calKey) return; calKey = key;
  const y = d.getFullYear(), m = d.getMonth(), first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
  const bm = (S.bday || '').match(/(\d{1,2})\D+(\d{1,2})/);
  let h = `<div class="ch"><span>${y}. ${pad(m + 1)}</span><span>CALENDAR</span></div><div class="cg">` + DOW.map((w, i) => `<span class="w${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</span>`).join('');
  for (let i = 0; i < first; i++) h += '<span class="o">.</span>';
  for (let dd = 1; dd <= days; dd++) {
    const wd = (first + dd - 1) % 7, cls = [dd === d.getDate() ? 't' : '', wd === 0 ? 'sun' : wd === 6 ? 'sat' : '', bm && +bm[1] === m + 1 && +bm[2] === dd ? 'b' : ''].filter(Boolean).join(' ');
    h += `<span class="${cls}">${dd}</span>`;
  }
  $('#cal').innerHTML = h + '</div>';
}
function renderClock() {
  const d = new Date();
  $('#clock').firstChild.nodeValue = pad(d.getHours()) + ':' + pad(d.getMinutes());
  $('#secs').textContent = pad(d.getSeconds());
  $('#date').textContent = `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}. ${DOW[d.getDay()]}요일`;
  $('#greet').textContent = isBday(d) ? `🎂 생일 축하합니다, ${S.name}` : greeting();
  const p = (d - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5;
  $('#dayFill').style.width = (p * 100).toFixed(2) + '%';
  $('#dayTxt').innerHTML = `<span>DAY ${Math.floor(p * 100)}%</span><span>${Math.ceil((new Date(d.getFullYear() + 1, 0, 1) - d) / 864e5)} DAYS TO ${d.getFullYear() + 1}</span>`;
  renderCal(d);
}
let tickerFact = '';
function renderTicker() {
  const items = [];
  const d = new Date();
  items.push(['TODAY', `${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일`]);
  if (wx) items.push(['WEATHER', `${wx.place || ''} ${WMO[wx.current.weather_code] || ''} ${Math.round(wx.current.temperature_2m)}° · 최저 ${Math.round(wx.daily.temperature_2m_min[0])}° 최고 ${Math.round(wx.daily.temperature_2m_max[0])}° · 강수 ${wx.daily.precipitation_probability_max[0] ?? 0}%`]);
  const na = alarms.slice().sort((a, b) => a.at - b.at)[0];
  if (na) items.push(['NEXT ALARM', alarmText(na)]);
  if (timers.length) items.push(['TIMERS', timers.length + '개 실행 중']);
  if (!tickerFact) tickerFact = fact();
  items.push(['DID YOU KNOW', tickerFact]);
  items.push(['TIP', ['“10분만 재줘”라고 말해 보세요', '“아이유 노래 틀어줘”로 노래를 찾을 수 있어요', '스페이스바로도 말할 수 있어요', '“기억해”로 무엇이든 기억시켜 보세요'][d.getMinutes() % 4]]);
  const el = $('#tickerIn');
  const html = items.map(([k, v]) => `<b>${k}</b>${v.replace(/</g, '&lt;')}`).join('');
  if (el._h === html) return;
  el._h = html; el.innerHTML = html;
  el.style.animationDuration = Math.max(30, el.textContent.length * 0.28) + 's';
}

/* ───────────── 빠른 실행 (터치) ───────────── */
function addTimer(ms) {
  const tid = Date.now(); timers.push({ id: tid, end: Date.now() + ms, total: ms }); saveTimers(); renderPlates(); renderTicker();
  lastMade = { kind: 'timer', id: tid, ts: Date.now() };
}
function tapFx() { lastAct = Date.now(); audio(); chirp(true); }
document.querySelectorAll('[data-min]').forEach(b => b.addEventListener('click', () => {
  tapFx(); const m = +b.dataset.min; addTimer(m * 60000); log('sys', `⏱ ${m}분 타이머 시작`); toast(`${m}분 타이머를 시작했어요`);
}));
function openTimeDlg(mode) {
  const f = $('#timeForm'); $('#timeDlg').dataset.mode = mode;
  $('#timeTitle').textContent = mode === 'timer' ? '타이머 직접 설정' : '알람 추가';
  $('#tdTimer').style.display = mode === 'timer' ? '' : 'none';
  $('#tdAlarm').style.display = mode === 'alarm' ? '' : 'none';
  if (mode === 'alarm') { const d = new Date(Date.now() + 3600000); f.elements.at.value = pad(d.getHours()) + ':00'; f.elements.daily.checked = false; }
  $('#timeDlg').showModal();
}
$('#qTimerCustom').addEventListener('click', () => { tapFx(); openTimeDlg('timer'); });
$('#qAlarm').addEventListener('click', () => { tapFx(); openTimeDlg('alarm'); });
$('#timeDlg').addEventListener('close', () => {
  if ($('#timeDlg').returnValue !== 'ok') return;
  const f = $('#timeForm');
  if ($('#timeDlg').dataset.mode === 'timer') {
    const ms = ((+f.elements.min.value || 0) * 60 + (+f.elements.sec.value || 0)) * 1000;
    if (ms <= 0 || ms > 24 * 3600000) return toast('1초에서 24시간 사이로 정해 주세요');
    addTimer(ms); log('sys', `⏱ ${durKo(ms)} 타이머 시작`); toast(`${durKo(ms)} 타이머를 시작했어요`);
  } else {
    const v = f.elements.at.value; if (!v) return;
    const [hh, mi] = v.split(':').map(Number), at = new Date(); at.setHours(hh, mi, 0, 0); if (at <= new Date()) at.setDate(at.getDate() + 1);
    if (alarms.some(a => Math.abs(a.at - at) < 30000)) return toast('같은 시각의 알람이 이미 있어요');
    const a = { id: Date.now(), at: +at, daily: f.elements.daily.checked };
    alarms.push(a); saveAlarms(); renderPlates(); renderTicker(); lastMade = { kind: 'alarm', id: a.id, ts: Date.now() };
    log('sys', `⏰ ${alarmText(a)} 알람 추가`); toast(`${alarmText(a)} 알람을 맞췄어요`);
  }
});
$('#swGo').addEventListener('click', () => {
  tapFx();
  if (sw.run) { sw.acc = swElapsed(); sw.run = false; } else { sw.start = Date.now(); sw.run = true; }
  saveSw(); renderSw();
});
$('#swLap').addEventListener('click', () => {
  tapFx(); if (!sw.run) return toast('스톱워치가 돌고 있을 때 랩을 기록할 수 있어요');
  sw.laps.push(swElapsed()); if (sw.laps.length > 99) sw.laps.shift(); saveSw(); renderSw();
});
$('#swReset').addEventListener('click', () => { tapFx(); sw.run = false; sw.acc = 0; sw.laps = []; saveSw(); renderSw(); });
$('#qMusic').addEventListener('click', () => { tapFx(); Music.on ? Music.stop() : Music.start(); renderStatus(); });
$('#qVolUp').addEventListener('click', () => { tapFx(); if (!Music.on) { Music.start(); renderStatus(); } toast('배경음악 볼륨 ' + Music.volume(0.1) + '%'); });
$('#qVolDn').addEventListener('click', () => { tapFx(); toast('배경음악 볼륨 ' + Music.volume(-0.1) + '%'); });
$('#plates').addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const id = +b.dataset.id, act = b.dataset.act; lastAct = Date.now();
  if (act === 'ring') { ringStop(); renderPlates(); return; }
  if (act === 'tdel') { timers = timers.filter(t => t.id !== id); saveTimers(); toast('타이머를 취소했어요'); }
  if (act === 'tplus') { const t = timers.find(x => x.id === id); if (t) { t.end += 60000; t.total += 60000; saveTimers(); toast('1분 추가했어요'); } plateSig = ''; }
  if (act === 'adel') { alarms = alarms.filter(a => a.id !== id); saveAlarms(); toast('알람을 삭제했어요'); }
  renderPlates(); renderTicker();
});

/* ───────────── 캔버스 HUD ───────────── */
const cv = $('#fx'), g = cv.getContext('2d');
let W = 0, H = 0, DPR = 1, bgCanvas = null, introT = -1e9, parts = [];
let level = 0, levelT = 0;
function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  cv.width = W * DPR; cv.height = H * DPR;
  bgCanvas = document.createElement('canvas'); bgCanvas.width = cv.width; bgCanvas.height = cv.height;
  const b = bgCanvas.getContext('2d'); b.scale(DPR, DPR);
  const s = 26, hh = s * Math.sqrt(3) / 2;
  b.strokeStyle = 'rgba(120,200,255,0.05)'; b.lineWidth = 1;
  for (let y = 0, r = 0; y < H + s; y += hh, r++) for (let x = (r % 2) * s * 0.75; x < W + s; x += s * 1.5) {
    b.beginPath(); for (let i = 0; i < 6; i++) { const a = Math.PI / 3 * i; b.lineTo(x + Math.cos(a) * s / 2, y + Math.sin(a) * s / 2); } b.closePath(); b.stroke();
  }
  const vg = b.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.2, W / 2, H / 2, Math.max(W, H) * 0.75);
  vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.75)'); b.fillStyle = vg; b.fillRect(0, 0, W, H);
  parts = Array.from({ length: Math.round(Math.min(90, W * H / 14000)) }, () => ({ x: Math.random() * W, y: Math.random() * H, v: 0.1 + Math.random() * 0.35, r: Math.random() * 1.6 + 0.3, a: Math.random() }));
}
addEventListener('resize', resize);
const easeOut = t => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
function rgba(c, a) { return `rgba(${c[0]},${c[1]},${c[2]},${a})`; }
function arc(r, a0, a1, w, col) { g.beginPath(); g.arc(0, 0, r, a0, a1); g.lineWidth = w; g.strokeStyle = col; g.stroke(); }
// 인트로 타임라인 (ms) — 점화 순서: 0 코어, 1 내부 링, 2 삼각, 3 점선, 4 회전 호, 5 세그먼트, 6 외곽 눈금, 7 음성 막대
const IGNITE = [900, 1250, 1550, 1850, 2150, 2450, 2750, 3050];
const BOOM = 4700, INTRO_END = 6200;
let spin = 0, lastTs = 0;
const clamp01 = x => Math.min(1, Math.max(0, x));
function frame(ts) {
  requestAnimationFrame(frame);
  const t = ts / 1000, dt = Math.min(0.05, (ts - lastTs) / 1000 || 0); lastTs = ts;
  const iT = ts - introT, inIntro = iT >= 0 && iT < INTRO_END + 1500;
  // 인트로 중에는 링이 빠르게 돌다가 서서히 안정
  const boost = inIntro ? (iT < BOOM ? 1 + 5 * clamp01((iT - 900) / 3800) : 1 + 5 * Math.max(0, 1 - (iT - BOOM) / 1500)) : 1;
  spin += dt * boost;
  const A = i => inIntro ? easeOut((iT - IGNITE[i]) / 300) : 1;
  g.setTransform(DPR, 0, 0, DPR, 0, 0);
  g.clearRect(0, 0, W, H);
  const bgA = inIntro ? clamp01((iT - BOOM + 200) / 900) : 1;
  if (bgCanvas && bgA > 0) { g.globalAlpha = bgA; g.drawImage(bgCanvas, 0, 0, W, H); g.globalAlpha = 1; }
  const C = ring ? WARN : RGB;
  if (bgA > 0) {
    g.fillStyle = rgba(C, 0.5);
    for (const p of parts) { p.y -= p.v; if (p.y < -5) { p.y = H + 5; p.x = Math.random() * W; } g.globalAlpha = bgA * (0.25 + 0.35 * Math.sin(t + p.a * 6)); g.fillRect(p.x, p.y, p.r, p.r); }
    g.globalAlpha = 1;
    const sy = (t * 60) % (H + 200) - 100; const sg = g.createLinearGradient(0, sy - 60, 0, sy);
    sg.addColorStop(0, rgba(C, 0)); sg.addColorStop(1, rgba(C, 0.045 * bgA)); g.fillStyle = sg; g.fillRect(0, sy - 60, W, 60);
  }

  // 인트로 중에는 화면 정중앙, 끝나면 코어 칸으로 이동
  const el = $('#core').getBoundingClientRect();
  const mv = inIntro ? easeOut((iT - BOOM - 300) / 1100) : 1;
  const cx = W / 2 + (el.left + el.width / 2 - W / 2) * mv, cy = H / 2 + (el.top + el.height / 2 - H / 2) * mv;
  const Rf = Math.max(80, Math.min(el.width, el.height) * 0.44), Ri = W > H ? Math.max(120, Math.min(H * 0.28, W / 2 - 330)) : W * 0.3;
  const R = Ri + (Rf - Ri) * mv;
  const target = state === 'speak' ? 0.45 + 0.55 * Math.abs(Math.sin(t * 9.3) * Math.sin(t * 4.1 + 1)) : state === 'listen' ? 0.3 + 0.3 * Math.abs(Math.sin(t * 6)) : state === 'think' ? 0.25 : 0.06;
  const realLv = ttsLevel();
  level += ((realLv >= 0 ? 0.08 + realLv * 0.92 : target) - level) * (realLv >= 0 ? 0.35 : 0.18);
  let lv = level;
  if (inIntro && iT < BOOM) lv = 0.1 + 0.9 * clamp01((iT - 3000) / (BOOM - 3000)) * (0.6 + 0.4 * Math.sin(t * 30));

  g.save(); g.translate(cx, cy); g.globalCompositeOperation = 'lighter';
  // 전원 투입 전 깜빡이는 점
  if (inIntro && iT < IGNITE[0] + 300) {
    const f = iT < 0 ? 0 : (Math.random() < 0.5 ? 1 : 0.3) * clamp01(iT / 600);
    g.fillStyle = rgba(C, f); g.beginPath(); g.arc(0, 0, 3 + 4 * f, 0, Math.PI * 2); g.fill();
  }
  // 광륜
  g.globalAlpha = A(0);
  const glow = g.createRadialGradient(0, 0, R * 0.1, 0, 0, R * 1.25);
  glow.addColorStop(0, rgba(C, 0.22 + lv * 0.25)); glow.addColorStop(0.45, rgba(C, 0.06)); glow.addColorStop(1, rgba(C, 0));
  g.fillStyle = glow; g.beginPath(); g.arc(0, 0, R * 1.25, 0, Math.PI * 2); g.fill();
  // 외곽 눈금 — 점화 시 시계 방향으로 그려짐
  g.globalAlpha = 1;
  const tk = A(6);
  if (tk > 0) {
    g.save(); g.rotate(spin * 0.05);
    const nT = Math.floor(120 * tk);
    for (let i = 0; i < nT; i++) { const a = i / 120 * Math.PI * 2, L = i % 10 === 0 ? 10 : i % 5 === 0 ? 6 : 3; g.strokeStyle = rgba(C, i % 10 === 0 ? 0.8 : 0.35); g.lineWidth = 1; g.beginPath(); g.moveTo(Math.cos(a) * R, Math.sin(a) * R); g.lineTo(Math.cos(a) * (R - L), Math.sin(a) * (R - L)); g.stroke(); }
    g.restore();
    arc(R * 1.04, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * tk, 1, rgba(C, 0.25));
  }
  // 세그먼트 링
  g.globalAlpha = A(5);
  g.save(); g.rotate(spin * 0.22);
  for (let i = 0; i < 6; i++) { const a = i / 6 * Math.PI * 2; arc(R * 0.88, a, a + Math.PI / 4.2 * A(5), 7, rgba(C, 0.55)); }
  g.restore();
  g.globalAlpha = A(4);
  g.save(); g.rotate(-spin * 0.35);
  for (let i = 0; i < 3; i++) { const a = i / 3 * Math.PI * 2; arc(R * 0.79, a, a + Math.PI / 2.4 * A(4), 2, rgba(C, 0.8)); }
  g.restore();
  g.globalAlpha = A(3);
  g.save(); g.rotate(spin * 0.6); g.setLineDash([2, 7]); arc(R * 0.72, 0, Math.PI * 2, 2, rgba(C, 0.6)); g.setLineDash([]); g.restore();
  g.globalAlpha = 1;
  if (state === 'think') { g.save(); g.rotate(t * 5); arc(R * 0.95, 0, Math.PI * 0.6, 3, rgba(C, 0.95)); g.rotate(Math.PI); arc(R * 0.95, 0, Math.PI * 0.6, 3, rgba(C, 0.95)); g.restore(); }
  // 인트로 충전 게이지
  if (inIntro && iT > 1500 && iT < BOOM + 200) {
    const p = clamp01((iT - 1500) / (BOOM - 1700));
    arc(R * 1.12, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p, 3, rgba(C, 0.9));
    arc(R * 1.12, 0, Math.PI * 2, 1, rgba(C, 0.15));
  }
  // 음성 막대
  g.globalAlpha = A(7);
  const bars = 72, br = R * 0.58;
  for (let i = 0; i < bars; i++) {
    const a = i / bars * Math.PI * 2;
    const amp = (0.25 + 0.75 * Math.abs(Math.sin(i * 1.7 + t * 7) * Math.cos(i * 0.6 - t * 3))) * lv;
    const L = 3 + amp * R * 0.22;
    g.strokeStyle = rgba(C, 0.35 + amp); g.lineWidth = 2;
    g.beginPath(); g.moveTo(Math.cos(a) * br, Math.sin(a) * br); g.lineTo(Math.cos(a) * (br + L), Math.sin(a) * (br + L)); g.stroke();
  }
  g.globalAlpha = 1;
  if (state === 'listen') for (let i = 0; i < 3; i++) { const p = (t * 0.8 + i / 3) % 1; arc(R * (0.6 + p * 0.6), 0, Math.PI * 2, 2, rgba(C, (1 - p) * 0.6)); }
  // 코어
  g.globalAlpha = A(0);
  const cr = R * (0.42 + lv * 0.06);
  const cg = g.createRadialGradient(0, 0, 0, 0, 0, cr);
  cg.addColorStop(0, 'rgba(255,255,255,0.95)'); cg.addColorStop(0.25, rgba(C, 0.85)); cg.addColorStop(0.7, rgba(C, 0.18)); cg.addColorStop(1, rgba(C, 0));
  g.fillStyle = cg; g.beginPath(); g.arc(0, 0, cr, 0, Math.PI * 2); g.fill();
  g.globalAlpha = A(1); arc(R * 0.44, 0, Math.PI * 2 * A(1), 1.5, rgba(C, 0.9));
  g.globalAlpha = A(2);
  g.save(); g.rotate(-spin * 0.15);
  g.strokeStyle = rgba(C, 0.7); g.lineWidth = 2; g.beginPath();
  for (let i = 0; i < 3; i++) { const a = i / 3 * Math.PI * 2 - Math.PI / 2; g.lineTo(Math.cos(a) * R * 0.3, Math.sin(a) * R * 0.3); } g.closePath(); g.stroke();
  g.restore();
  // 충격파
  if (inIntro && iT > BOOM) {
    const p = clamp01((iT - BOOM) / 1300);
    g.globalAlpha = 1;
    arc(R * (0.5 + p * 3.2), 0, Math.PI * 2, 6 * (1 - p) + 1, rgba(C, (1 - p) * 0.9));
    arc(R * (0.4 + p * 2.2), 0, Math.PI * 2, 2, rgba([255, 255, 255], (1 - p) * 0.6));
  }
  // 회전하는 문자 링 + 공전 위성
  const ringA = inIntro ? clamp01((iT - BOOM) / 800) : 1;
  if (ringA > 0) {
    g.globalAlpha = ringA * 0.75;
    const now2 = new Date();
    const txt = `J.A.R.V.I.S  ·  SYSTEM ONLINE  ·  ${pad(now2.getHours())}:${pad(now2.getMinutes())}:${pad(now2.getSeconds())}  ·  ${(STATE_KO[state] ? state.toUpperCase() : '')}  ·  CORE ${Math.round(60 + lv * 40)}%  ·  `;
    const tr = R * 1.2, fs = Math.max(9, Math.round(R * 0.045));
    g.font = `500 ${fs}px ui-monospace, Menlo, monospace`; g.fillStyle = rgba(C, 0.9); g.textAlign = 'center'; g.textBaseline = 'middle';
    const step = (fs * 0.72) / tr, n2 = Math.min(txt.length, Math.floor(Math.PI * 2 / step));
    g.save(); g.rotate(-spin * 0.08);
    for (let i = 0; i < n2; i++) { g.save(); g.rotate(i * step); g.translate(0, -tr); g.fillText(txt[i], 0, 0); g.restore(); }
    g.restore();
    // 바깥 각도 눈금 숫자
    g.globalAlpha = ringA * 0.45; g.font = `400 ${Math.max(8, Math.round(R * 0.035))}px ui-monospace, Menlo, monospace`;
    for (let i = 0; i < 12; i++) { const a2 = i / 12 * Math.PI * 2 - Math.PI / 2; g.fillText(String(i * 30).padStart(3, '0'), Math.cos(a2) * R * 1.32, Math.sin(a2) * R * 1.32); }
    // 위성
    g.globalAlpha = ringA;
    [[1.1, 0.5, 0], [0.97, -0.8, 2.1], [1.26, 0.3, 4.2]].forEach(([rr, sp, ph]) => {
      const an = spin * sp + ph;
      for (let k = 0; k < 14; k++) { const aa = an - k * 0.035 * Math.sign(sp); g.fillStyle = rgba(C, (1 - k / 14) * 0.5); g.beginPath(); g.arc(Math.cos(aa) * R * rr, Math.sin(aa) * R * rr, 2.2 * (1 - k / 14), 0, Math.PI * 2); g.fill(); }
      g.fillStyle = 'rgba(255,255,255,0.95)'; g.beginPath(); g.arc(Math.cos(an) * R * rr, Math.sin(an) * R * rr, 2.6, 0, Math.PI * 2); g.fill();
    });
    g.globalAlpha = 1;
  }
  g.globalCompositeOperation = 'source-over';
  // 중앙 글자
  g.globalAlpha = inIntro ? clamp01((iT - BOOM) / 500) : 1;
  if (g.globalAlpha > 0) {
    g.fillStyle = 'rgba(2,12,20,0.55)'; g.beginPath(); g.arc(0, 0, R * 0.2, 0, Math.PI * 2); g.fill();
    g.fillStyle = rgba(C, 1); g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `300 ${Math.round(R * 0.085)}px -apple-system, sans-serif`;
    g.fillText('J.A.R.V.I.S', 0, -R * 0.035);
    g.font = `500 ${Math.round(R * 0.05)}px -apple-system, sans-serif`; g.fillStyle = rgba(C, 0.7);
    g.fillText(ring ? 'TAP TO STOP' : ({ idle: 'TAP TO TALK', listen: 'LISTENING', think: 'PROCESSING', speak: 'SPEAKING' })[state], 0, R * 0.06);
  }
  g.globalAlpha = 1;
  g.restore();
}

/* ───────────── 시네마틱 인트로 ───────────── */
let introBus = null, introTimers = [], introOn = false;
function iAt(ms, fn) { introTimers.push(setTimeout(fn, ms)); }
function introSounds() {
  const a = audio(); if (!a) return;
  introBus = a.createGain(); introBus.gain.value = 0.9; introBus.connect(master);
  const T = a.currentTime + 0.05, bus = introBus;
  const nb = (() => { const b = a.createBuffer(1, a.sampleRate * 2, a.sampleRate); const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; return b; })();
  // 1) 전원 투입: 낮게 깔리며 올라가는 웅웅 소리
  { const o = a.createOscillator(), o2 = a.createOscillator(), f = a.createBiquadFilter(), gg = a.createGain();
    o.type = 'sawtooth'; o2.type = 'sine'; o.frequency.setValueAtTime(38, T); o.frequency.exponentialRampToValueAtTime(110, T + 4.5); o2.frequency.setValueAtTime(55, T);
    f.type = 'lowpass'; f.frequency.setValueAtTime(120, T); f.frequency.exponentialRampToValueAtTime(1800, T + 4.6);
    gg.gain.setValueAtTime(0, T); gg.gain.linearRampToValueAtTime(0.16, T + 0.8); gg.gain.linearRampToValueAtTime(0.28, T + 4.6); gg.gain.exponentialRampToValueAtTime(0.001, T + 4.85);
    o.connect(f); o2.connect(f); f.connect(gg); gg.connect(bus); o.start(T); o2.start(T); o.stop(T + 5); o2.stop(T + 5); }
  // 2) 링 점화 — 하나씩 올라가는 음
  const notes = [57, 60, 64, 67, 69, 72, 76, 79];
  IGNITE.forEach((ms, i) => {
    const t0 = T + ms / 1000, fr = 440 * Math.pow(2, (notes[i] - 69) / 12);
    tone(fr, t0, 0.5, 0.13, 'triangle', bus); tone(fr * 2, t0, 0.18, 0.05, 'sine', bus);
    const s = a.createBufferSource(), hp = a.createBiquadFilter(), gg = a.createGain();
    s.buffer = nb; hp.type = 'highpass'; hp.frequency.value = 3000; gg.gain.setValueAtTime(0.12, t0); gg.gain.exponentialRampToValueAtTime(0.001, t0 + 0.08);
    s.connect(hp); hp.connect(gg); gg.connect(bus); s.start(t0, Math.random()); s.stop(t0 + 0.1);
  });
  // 3) 상승음: 노이즈 스윕
  { const s = a.createBufferSource(), bp = a.createBiquadFilter(), gg = a.createGain(), t0 = T + 2.9, t1 = T + BOOM / 1000;
    s.buffer = nb; s.loop = true; bp.type = 'bandpass'; bp.Q.value = 2; bp.frequency.setValueAtTime(300, t0); bp.frequency.exponentialRampToValueAtTime(7000, t1);
    gg.gain.setValueAtTime(0, t0); gg.gain.linearRampToValueAtTime(0.32, t1 - 0.05); gg.gain.linearRampToValueAtTime(0, t1);
    s.connect(bp); bp.connect(gg); gg.connect(bus); s.start(t0); s.stop(t1 + 0.05); }
  // 4) 폭발: 저음 붐 + 화음
  { const t0 = T + BOOM / 1000;
    const o = a.createOscillator(), gg = a.createGain();
    o.frequency.setValueAtTime(110, t0); o.frequency.exponentialRampToValueAtTime(28, t0 + 0.9);
    gg.gain.setValueAtTime(0.9, t0); gg.gain.exponentialRampToValueAtTime(0.001, t0 + 1.4);
    o.connect(gg); gg.connect(bus); o.start(t0); o.stop(t0 + 1.5);
    const s = a.createBufferSource(), lp = a.createBiquadFilter(), g2 = a.createGain();
    s.buffer = nb; lp.type = 'lowpass'; lp.frequency.setValueAtTime(5000, t0); lp.frequency.exponentialRampToValueAtTime(200, t0 + 1.2);
    g2.gain.setValueAtTime(0.4, t0); g2.gain.exponentialRampToValueAtTime(0.001, t0 + 1.4);
    s.connect(lp); lp.connect(g2); g2.connect(bus); s.start(t0); s.stop(t0 + 1.5);
    const pad = a.createGain(), plp = a.createBiquadFilter();
    plp.type = 'lowpass'; plp.frequency.value = 2200; pad.gain.setValueAtTime(0, t0); pad.gain.linearRampToValueAtTime(0.12, t0 + 0.15); pad.gain.exponentialRampToValueAtTime(0.001, t0 + 3.2);
    plp.connect(pad); pad.connect(bus);
    [45, 57, 64, 69, 71, 76].forEach(n => [-6, 6].forEach(dt => { const x = a.createOscillator(); x.type = 'sawtooth'; x.frequency.value = 440 * Math.pow(2, (n - 69) / 12); x.detune.value = dt; x.connect(plp); x.start(t0); x.stop(t0 + 3.3); }));
  }
  // 5) 온라인 차임
  [[81, 0], [88, 0.12], [93, 0.24]].forEach(([n, d]) => tone(440 * Math.pow(2, (n - 69) / 12), T + (BOOM + 600) / 1000 + d, 0.6, 0.1, 'sine', bus));
}
function introText() {
  const L = $('#iLeft'), Rt = $('#iRight'), pct = $('#iPct');
  L.textContent = ''; Rt.textContent = ''; pct.textContent = '';
  const lines = [
    'INITIALIZING CORE REACTOR',
    'POWER CELLS ........... 100%',
    'NEURAL NETWORK ........ SYNCED',
    'VOICE MATRIX .......... ' + (SR ? 'ONLINE' : 'TEXT MODE'),
    'SPEECH SYNTHESIS ...... ' + (synth ? 'ONLINE' : 'OFFLINE'),
    'ENVIRONMENT LINK ...... ESTABLISHED',
    'MEMORY BANK ........... ' + getMem().length + ' ENTRIES',
    'ALARM SCHEDULER ....... ' + alarms.length + ' ACTIVE',
    'AI CORE ............... ' + (S.aiKey ? 'CLAUDE LINKED' : 'LOCAL'),
    'SECURITY PROTOCOLS .... ENGAGED'
  ];
  lines.forEach((l, i) => iAt(1300 + i * 300, () => {
    L.textContent += l + '\n';
    if (AC) tone(1900, AC.currentTime, 0.025, 0.035, 'square', introBus || master);
  }));
  const hex = () => Array.from({ length: 4 }, () => Math.floor(Math.random() * 65536).toString(16).toUpperCase().padStart(4, '0')).join(' ');
  for (let i = 0; i < 26; i++) iAt(1200 + i * 130, () => {
    const rows = Rt.textContent.split('\n').filter(Boolean); rows.push(hex()); Rt.textContent = rows.slice(-12).join('\n') + '\n';
  });
  const t0 = performance.now();
  const tickPct = () => {
    if (!introOn) return;
    const e = performance.now() - t0;
    if (e < 1500) { pct.textContent = ''; } else if (e < BOOM) { pct.textContent = 'SYSTEM INITIALIZING  ' + Math.floor(clamp01((e - 1500) / (BOOM - 1700)) * 100) + '%'; }
    else { pct.textContent = ''; return; }
    requestAnimationFrame(tickPct);
  };
  requestAnimationFrame(tickPct);
}
function finishIntro(skipped) {
  if (!introOn) return;
  introOn = false;
  introTimers.forEach(clearTimeout); introTimers = [];
  const fx = $('#introFx'); fx.classList.remove('on', 'flash', 'title');
  $('#hud').classList.remove('off');
  if (skipped) {
    introT = performance.now() - INTRO_END - 2000;
    if (introBus && AC) { introBus.gain.setTargetAtTime(0, AC.currentTime, 0.08); }
  }
  introGreeting();
}
async function introGreeting() {
  const parts2 = ['자비스 온라인.', greeting()];
  if (isBday()) { parts2.push('그리고 생일 축하드립니다! 멋진 하루 보내세요.'); bdaySong(); }
  const j = await Promise.race([updateWx(), sleep(2500).then(() => null)]);
  if (j) parts2.push(`현재 ${j.place ? j.place + '은 ' : ''}${WMO[j.current.weather_code] || ''}, ${Math.round(j.current.temperature_2m)}도입니다.`);
  const up = alarms.filter(a => a.at - Date.now() < 18 * 3600000).sort((a, b) => a.at - b.at)[0];
  if (up) parts2.push(`${alarmText(up)} 알람이 있습니다.`);
  parts2.push('무엇을 도와드릴까요?');
  log('sys', 'SYSTEM BOOT · ALL MODULES ONLINE');
  say(parts2.join(' '));
}
function intro() {
  if (introOn) finishIntro(true);
  hush(); audio();
  introOn = true;
  updateWx(); // 인사 때 쓸 날씨를 미리 받아 둠
  const fx = $('#introFx');
  $('#hud').classList.add('off');
  fx.classList.remove('flash', 'title'); fx.classList.add('on');
  introT = performance.now() + 60;
  introSounds();
  introText();
  iAt(BOOM - 80, () => { fx.classList.add('flash'); $('#iLeft').textContent = ''; $('#iRight').textContent = ''; });
  iAt(BOOM + 250, () => fx.classList.add('title'));
  iAt(BOOM + 1300, () => $('#hud').classList.remove('off'));
  iAt(INTRO_END, () => finishIntro(false));
}
function boot() {
  // iOS: 탭 제스처 안에서 오디오와 음성 합성을 깨운다
  audio();
  if (synth) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; u.lang = 'ko-KR'; synth.speak(u); }
  $('#boot').classList.add('hide');
  wake();
  intro();
}

/* ───────────── 설정 대화상자 ───────────── */
function openSettings() {
  const f = $('#setForm'); loadVoices();
  for (const k of ['name', 'bday', 'voice', 'gender', 'pitch', 'rate', 'color', 'city', 'aiKey', 'aiModel', 'ttsKey', 'ttsVoice', 'musicSvc']) if (f.elements[k]) f.elements[k].value = S[k] ?? '';
  for (const k of ['idle', 'wake', 'hourly']) f.elements[k].checked = !!S[k];
  $('#setDlg').showModal();
}
$('#setDlg').addEventListener('close', () => {
  if ($('#setDlg').returnValue !== 'ok') { applyColor(S.color); return; }
  const f = $('#setForm'); const prevCity = S.city;
  for (const k of ['name', 'bday', 'voice', 'gender', 'color', 'city', 'aiKey', 'aiModel', 'ttsKey', 'ttsVoice', 'musicSvc']) S[k] = (f.elements[k].value || '').trim();
  S.pitch = +f.elements.pitch.value || 0;
  S.rate = +f.elements.rate.value || 1;
  for (const k of ['idle', 'wake', 'hourly']) S[k] = f.elements[k].checked;
  if (!S.name) S.name = DEF.name;
  applyColor(S.color); saveS();
  if (S.wake) wake(); else releaseWake();
  if (prevCity !== S.city) { loc = null; LS.set('loc', null); updateWx(true); }
  aiHist = []; ttsWarned = false;
  renderStatus(); toast('설정을 저장했습니다.');
});
$('#previewBtn').addEventListener('click', () => {
  const f = $('#setForm'), keep = { voice: S.voice, gender: S.gender, pitch: S.pitch, rate: S.rate, ttsKey: S.ttsKey, ttsVoice: S.ttsVoice };
  S.ttsKey = f.elements.ttsKey.value.trim(); S.ttsVoice = f.elements.ttsVoice.value; ttsWarned = false;
  S.voice = f.elements.voice.value; S.gender = f.elements.gender.value; S.pitch = +f.elements.pitch.value || 0; S.rate = +f.elements.rate.value || 1;
  const v = pickVoice();
  say(`안녕하십니까, ${f.elements.name.value || S.name}. 자비스입니다. 모든 시스템이 정상입니다.`, { silentLog: true });
  toast('미리 듣기: ' + (S.ttsKey ? 'Google ' + S.ttsVoice.replace('ko-KR-', '') : (v ? v.name : '기본 목소리')));
  setTimeout(() => Object.assign(S, keep), 50);
});
$('#setForm').elements.color.addEventListener('change', e => applyColor(e.target.value));
$('#resetBtn').addEventListener('click', () => {
  if (!confirm('기억, 알람, 타이머, 설정을 모두 지울까요?')) return;
  ['settings', 'mem', 'alarms', 'timers', 'sw', 'loc'].forEach(k => localStorage.removeItem('jv.' + k));
  location.reload();
});

/* ───────────── 이벤트 ───────────── */
$('#bootBtn').addEventListener('click', boot);
$('#core').addEventListener('click', () => introOn ? finishIntro(true) : listen());
$('#introFx').addEventListener('click', () => finishIntro(true));
$('#micBtn').addEventListener('click', listen);
$('#bar').addEventListener('submit', e => {
  e.preventDefault(); audio();
  const v = $('#input').value; $('#input').value = '';
  if (v.trim()) handle(v); else listen();
});
$('#helpBtn').addEventListener('click', () => $('#helpDlg').showModal());
$('#setBtn').addEventListener('click', openSettings);
addEventListener('keydown', e => {
  if (document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if ($('#setDlg').open || $('#helpDlg').open) return;
  if (!$('#boot').classList.contains('hide')) { if (e.code === 'Space' || e.key === 'Enter') { e.preventDefault(); boot(); } return; }
  if (introOn) { e.preventDefault(); finishIntro(true); return; }
  if (e.code === 'Space' || e.key === '`') { e.preventDefault(); listen(); }
  else if (e.key === 'Escape') { ringStop(); hush(); if (state === 'listen' && rec) try { rec.abort(); } catch (x) {} }
  else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) { $('#input').focus(); }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { wake(); checkAlarms(); checkTimers(); updateWx(); }
});

/* ───────────── 주기 작업 ───────────── */
let lastIdle = Date.now(), lastHour = new Date().getHours();
setInterval(() => {
  if (!$('#boot').classList.contains('hide')) { renderClock(); return; }
  checkAlarms(); checkTimers(); renderPlates(); renderClock();
  const d = new Date();
  if (S.hourly && d.getHours() !== lastHour && d.getMinutes() === 0 && state === 'idle' && !ring) say(`${ampm(d.getHours(), 0)}입니다.`);
  lastHour = d.getHours();
  if (S.idle && !introOn && state === 'idle' && !ring && document.visibilityState === 'visible' && Date.now() - lastIdle > 10 * 60000 && Date.now() - lastAct > 2 * 60000) {
    lastIdle = Date.now(); say(fact());
  }
}, 250);
setInterval(() => updateWx(), 15 * 60000);
setInterval(() => { if (sw.run) renderSw(); }, 100);
setInterval(() => { tickerFact = fact(); renderTicker(); }, 5 * 60000);

/* ───────────── 시작 ───────────── */
$('#ttsVoiceSel').innerHTML = GVOICES.map(([id, label]) => `<option value="${id}">${label} — ${id.replace('ko-KR-', '')}</option>`).join('');
resize(); renderClock(); renderStatus(); renderPlates(); renderTicker();
requestAnimationFrame(frame);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});

// 테스트용 노출
window.JV = { handle, route, normNums, parseAlarm, tryCalc, wikiQuery, sinoVal, state: () => state };
})();
