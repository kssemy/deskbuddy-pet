const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, screen, shell, Tray } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID, createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { downloadVerified } = require('./update-download');
const { listenForEvents, broadcastDeskBuddyEvent } = require('./release-events');
const { step } = require('./motion');
const { workState } = require('./worktime');
const { charactersMeet } = require('./meeting');
const { workMinutesForDay, tasksForDay } = require('./history');
const { envelope, fitToDisplays, homeSlot, resizeAnchoredPanel } = require('./desktop');
const { visibleBounds, cutoutBackground } = require('./image-bounds');
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();

let petWindow;
let tray;
let panelWindow; let guideWindow;
let topWindow;
let updateWindow;
let panelMode;
let panelPlacement;
let data;
let charactersHidden = false;
let visibilityActivated = false;
let position;
let ownDragStart; let ownDragAt = 0;
let workAreas = [];
const friendVisual = () => ({ left: (190 - data.size) / 2, right: (190 + data.size) / 2,
  top: 381 - data.size, bottom: 395 });
function roamingVelocity() {
  const angle = Math.random() * Math.PI * 2;
  const speed = 0.7 + Math.random() * 0.6;
  return { x: Math.cos(angle) * speed, y: Math.sin(angle) * speed };
}
let velocity = roamingVelocity();
let nextOwnTurn = 0;
let paused = false;
let dragging = false;
let ownPinned = false;
let alignedSide;

let ownHitRects = [];
let ownInteractive = false;
ipcMain.on('own-hit-rects', (event, rects) => {
  if (event.sender === petWindow?.webContents) ownHitRects = rects;
});
function updateOwnInput() {
  if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return;
  const point = screen.getCursorScreenPoint();
  const bounds = petWindow.getBounds();
  const x = point.x - bounds.x, y = point.y - bounds.y;
  const active = !!ownDragStart || dragging || ownHitRects.some(r => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
  if (active !== ownInteractive) {
    ownInteractive = active;
    petWindow.setIgnoreMouseEvents(!active, { forward: true });
  }
}
let lastCursorPoint;
let lastCursorMovedAt = 0;
let movement;
let speechTimer;
let activeSession;
let workTimer;
let loggedPositionError = false;
let moveErrorUntil = 0;
let remoteSession;
let remoteError = '';
let remoteChecked = false;
let remoteTimer;
let stopReleaseEvents;
let foregroundWatcher;
let lastReleaseHint = '';
let remoteSyncQueue = null;
let lastPublishedPresence = '';
const onlineFriends = new Map();
const observedPresence = new Map();
let poseSyncQueue = Promise.resolve();
let reaction = null;
let pendingRelease;
let ignoredRelease;
let lastUpdateCheck = Date.now();
const seenReactions = new Map();
const remoteWindows = new Map();
const meeting = new Set();
const lastHighfive = new Map();
const RELEASE_URL = 'https://github.com/kssemy/deskbuddy-pet/releases/latest';
const RELEASE_API = 'https://api.github.com/repos/kssemy/deskbuddy-pet/releases/latest';
const REMOTE_URL = 'https://tgyfscvjnkaiykyfyzcc.supabase.co/rest/v1';
const REMOTE_KEY = 'sb_publishable_4bdFjW6A7ahg9AaaV8AetQ_KEFbNYvw';
const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

function dataPath() { return path.join(app.getPath('userData'), 'prototype.json'); }
function syncWindowsStartup() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const shortcut = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'DeskBuddy.lnk');
  if (data.autoLaunch) {
    fs.mkdirSync(path.dirname(shortcut), { recursive: true });
    if (!shell.writeShortcutLink(shortcut, 'create', { target: process.execPath, cwd: path.dirname(process.execPath), description: 'DeskBuddy' }))
      throw new Error('Windows 자동 실행을 등록하지 못했어요.');
  } else fs.rmSync(shortcut, { force: true });
  const desktopShortcut = path.join(app.getPath('desktop'), 'DeskBuddy.lnk');
  if (fs.existsSync(desktopShortcut) && !shell.writeShortcutLink(desktopShortcut, 'update', {
    target: process.execPath, cwd: path.dirname(process.execPath), description: 'DeskBuddy' }))
    throw new Error('바탕화면 바로가기를 갱신하지 못했어요.');
  app.setLoginItemSettings({ openAtLogin: false });
}
function sessionPath() { return path.join(app.getPath('userData'), 'pet-account-session.bin'); }
function aiKeyPath() { return path.join(app.getPath('userData'), 'openai-key.bin'); }
function imagePath() { return path.join(app.getPath('userData'), 'character.png'); }
function displayImagePath() {
  const id = data?.currentCharacterId;
  if (id && /^[a-f0-9]{64}$/.test(id) && fs.existsSync(wardrobePath(id))) return wardrobePath(id);
  return fs.existsSync(imagePath()) ? imagePath() : path.join(__dirname, 'default-character.png');
}
function wardrobePath(id) {
  const folder = path.join(app.getPath('userData'), 'wardrobe');
  const gif = path.join(folder, `${id}.gif`);
  return fs.existsSync(gif) ? gif : path.join(folder, `${id}.png`);
}
function posePath(name) { return path.join(app.getPath('userData'), 'poses', name); }
function imageUrl(file) { return `${pathToFileURL(file).href}?v=${fs.statSync(file).mtimeMs}`; }
function visibleImagePath(file) {
  if (path.extname(file).toLowerCase() === '.gif') return file;
  const stat = fs.statSync(file);
  const name = createHash('sha1').update(`${file}:${stat.size}:${stat.mtimeMs}`).digest('hex') + '.png';
  const output = path.join(app.getPath('userData'), 'visible-images', name);
  if (fs.existsSync(output)) return output;
  const image = nativeImage.createFromPath(file);
  if (image.isEmpty()) return file;
  const { width, height } = image.getSize();
  const bounds = visibleBounds(image.toBitmap(), width, height);
  if (bounds.width === width && bounds.height === height) return file;
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image.crop(bounds).toPNG());
  return output;
}
function isPng(file) {
  const header = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, 8, 0); } finally { fs.closeSync(fd); }
  return header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
}
function imageBytes(file, allowGif = false) {
  const original = fs.readFileSync(file);
  const gif = original.subarray(0, 6).toString('ascii');
  if (allowGif && (gif === 'GIF87a' || gif === 'GIF89a')) {
    if (original.length < 14) throw new Error('GIF 파일을 읽을 수 없어요.');
    const width = original.readUInt16LE(6), height = original.readUInt16LE(8);
    if (!width || !height || width * height > 16_000_000 || original.length > 10_000_000)
      throw new Error('GIF 크기가 너무 커요.');
    return original;
  }
  const png = isPng(file);
  if (!png && !(original[0] === 0xff && original[1] === 0xd8 && original[2] === 0xff))
    throw new Error('PNG 또는 JPG 파일을 선택해 주세요.');
  const image = nativeImage.createFromBuffer(original);
  if (image.isEmpty()) throw new Error('이미지 파일을 읽을 수 없어요.');
  const { width, height } = image.getSize();
  if (width * height > 16_000_000) throw new Error('이미지가 너무 커요.');
  const bitmap = image.toBitmap();
  return cutoutBackground(bitmap, width, height) || !png
    ? nativeImage.createFromBitmap(bitmap, { width, height }).toPNG() : original;
}
function loadData() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(dataPath(), 'utf8')); } catch {}
  const tasks = [...(saved.tasks || []).map(task => ({ ...task, day: task.day || today() })),
    ...(saved.fixedTasks || []).map(task => ({ ...task, day: task.day || today(), pinned: true }))]
    .map(task => ({ ...task, completedAt: task.done ? (task.completedAt || task.day) : '' }));
  return { size: 130, bubbleOpacity: 100, glowColor: '#ffe156', tasks: [], taskHistory: [], memos: [], shareTodos: false, completedTodos: 'bottom', speech: '', workStart: '09:00', workEnd: '18:00',
    lunchStart: '12:00', lunchEnd: '13:00', sessions: [], followMouse: false,
    alwaysOnTop: true, autoLaunch: false, ownPinned: false, poseFilesByCharacter: {}, poseIntervalSecondsByCharacter: {},
    wardrobe: [], characterHistory: [], currentCharacterId: 'default',
    ...saved, fixedTasks: [], tasks,
    poseFilesByCharacter: saved.poseFilesByCharacter || { [saved.currentCharacterId || 'default']: saved.poseFiles || [] },
    poseFiles: [], poseSets: [] };
}
function rememberCharacter(bytes, label) {
  const id = createHash('sha256').update(bytes).digest('hex');
  const file = path.join(app.getPath('userData'), 'wardrobe', `${id}.${bytes.subarray(0, 3).toString('ascii') === 'GIF' ? 'gif' : 'png'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
  if (!data.wardrobe.some(item => item.id === id)) {
    data.wardrobe.unshift({ id, label: String(label || '캐릭터').slice(0, 60), addedAt: Date.now() });
  }
  return id;
}
function wardrobeData() {
  const defaultFile = path.join(__dirname, 'default-character.png');
  return [{ id: 'default', label: '기본 캐릭터', url: imageUrl(visibleImagePath(defaultFile)), active: data.currentCharacterId === 'default', poses: posesFor('default'), poseIntervalSeconds: poseIntervalSecondsFor('default') },
    ...data.wardrobe.filter(item => /^[a-f0-9]{64}$/.test(item.id) && fs.existsSync(wardrobePath(item.id))).map(item => ({ ...item,
      url: imageUrl(visibleImagePath(wardrobePath(item.id))), active: data.currentCharacterId === item.id, poses: posesFor(item.id), poseIntervalSeconds: poseIntervalSecondsFor(item.id) }))];
}
function poseIntervalSecondsFor(id) { return data.poseIntervalSecondsByCharacter?.[id] || 8; }
function posesFor(id) {
  return (data.poseFilesByCharacter?.[id] || []).filter(name => /^pose-[\w-]+\.png$/.test(name) && fs.existsSync(posePath(name)))
    .map(name => ({ name, url: imageUrl(visibleImagePath(posePath(name))) }));
}
function selectCharacter(id) {
  if (id !== 'default' && (!/^[a-f0-9]{64}$/.test(id) || !data.wardrobe.some(item => item.id === id && fs.existsSync(wardrobePath(id)))))
    throw new Error('옷장에 없는 캐릭터예요.');
  if (id === 'default') fs.rmSync(imagePath(), { force: true });
  else if (path.extname(wardrobePath(id)) === '.gif') fs.rmSync(imagePath(), { force: true });
  else fs.copyFileSync(wardrobePath(id), imagePath());
  const changed = data.currentCharacterId !== id;
  if (changed) {
    data.currentCharacterId = id;
    data.characterHistory.push({ id, at: Date.now() });
  }
  saveData();
  if (changed && remoteSession) void queuePosePublish().catch(() => {});
  return publicData();
}
function saveData() {
  fs.writeFileSync(dataPath(), JSON.stringify(data, null, 2));
  broadcast();
}
function publicData() {
  const wardrobe = wardrobeData();
  return { ...data, monitorId: String(preferredDisplay()?.id ?? data.monitorId ?? ''), platform: process.platform, image: imageUrl(visibleImagePath(displayImagePath())),
    displays: screen.getAllDisplays().map((display, index) => ({ id: String(display.id), label: '모니터 ' + (index + 1) + (display.id === screen.getPrimaryDisplay().id ? ' · 주 모니터' : '') + ' (' + display.size.width + '×' + display.size.height + ')' })),
    wardrobe,
    workStatus: workState(new Date(), data),
    remote: { connected: !!remoteSession, name: remoteSession?.name || '', error: remoteError,
      checked: remoteChecked, friendCount: onlineFriends.size, friends: [...onlineFriends.values()].map(row => ({ id: row.member_id, name: row.name || row.member_id, hidden: !!data.hiddenFriends?.includes(row.member_id) })) },
    poses: wardrobe.find(item => item.id === data.currentCharacterId)?.poses || [],
    poseIntervalSeconds: poseIntervalSecondsFor(data.currentCharacterId) };
}
function broadcast() {
  for (const win of [petWindow, panelWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('data-changed', publicData());
  }
}
function petBounds() {
  return envelope(workAreas, ownVisual());
}
function ownVisual() {
  const left = (240 - data.size) / 2;
  return { left, right: left + data.size, top: 492 - data.size, bottom: 515 };
}
function preferredDisplay() {
  if (!data?.monitorId) return null;
  const displays = screen.getAllDisplays();
  const exact = displays.find(display => String(display.id) === data.monitorId);
  if (exact) return exact;
  const hint = data.monitorHint;
  if (!hint) return null;
  const matches = displays.filter(display => display.label === hint.label);
  return matches.find(display => display.bounds.x === hint.x && display.bounds.y === hint.y)
    || (matches.length === 1 ? matches[0] : null);
}
function selectedDisplay() { return preferredDisplay() || screen.getPrimaryDisplay(); }
function rememberMonitor(id) {
  const display = screen.getAllDisplays().find(item => String(item.id) === id);
  if (id && !display) return;
  data.monitorId = id;
  data.monitorHint = display ? { label: display.label, x: display.bounds.x, y: display.bounds.y } : null;
}
ipcMain.on('select-monitor', (event, id) => {
  if (event.sender !== panelWindow?.webContents) return;
  rememberMonitor(id);
  positionControls();
  arrangeHome(alignedSide);
  saveData();
});
function positionControls() {
  const area = selectedDisplay().workArea;
  if (topWindow && !topWindow.isDestroyed()) topWindow.setPosition(area.x + 6, area.y + area.height - 38);
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.setPosition(area.x + 80, area.y + area.height - 164);
}
let lastDisplayId;
function refreshWorkAreas() {
  workAreas = screen.getAllDisplays().map(display => display.workArea);
  positionControls();
  if (data) {
    const id = selectedDisplay().id;
    if (petWindow && data.monitorId && id !== lastDisplayId) arrangeHome(alignedSide);
    lastDisplayId = id;
    broadcast();
  }
}
function placeWindow(window, x, y) {
  x = Math.round(x); y = Math.round(y);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
      x < -2147483648 || x > 2147483647 || y < -2147483648 || y > 2147483647) return false;
  try { window.setPosition(x, y); return true; }
  catch (error) {
    if (!loggedPositionError) {
      loggedPositionError = true;
      try { fs.writeFileSync(path.join(app.getPath('userData'), 'position-error.json'), JSON.stringify({ x, y, bounds: window.getBounds(), message: error.message })); }
      catch {}
    }
    return false;
  }
}
function movePet() {
  if (ownDragStart && Date.now() - ownDragAt > 15000) { ownDragStart = null; dragging = false; }
  if (ownPinned || dragging || ownDragStart || panelWindow || Date.now() < moveErrorUntil || !petWindow || petWindow.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  const window = petWindow.getBounds();
  const visual = ownVisual();
  if (!data.followMouse && cursor.x >= window.x + visual.left && cursor.x <= window.x + visual.right &&
      cursor.y >= window.y + visual.top && cursor.y <= window.y + visual.bottom) return;
  const b = petBounds();
  if (data.followMouse) {
    position.x = Math.max(b.minX, Math.min(b.maxX, position.x + Math.max(-2, Math.min(2, cursor.x - 120 - position.x))));
    position.y = Math.max(b.minY, Math.min(b.maxY, position.y + Math.max(-2, Math.min(2, cursor.y - 425 - position.y))));
  } else {
    [position.x, velocity.x] = step(position.x, velocity.x, b.minX, b.maxX);
    [position.y, velocity.y] = step(position.y, velocity.y, b.minY, b.maxY);
  }
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    position = { x: window.x, y: window.y };
    return;
  }
  const fitted = fitToDisplays(position.x, position.y, workAreas, ownVisual());
  if (!placeWindow(petWindow, fitted.x, fitted.y)) {
    position = { x: window.x, y: window.y };
    velocity = { x: -velocity.x, y: -velocity.y };
    moveErrorUntil = Date.now() + 1000;
  }
}
function moveRemotePets() {
  const visual = friendVisual();
  const b = envelope(workAreas, visual);
  const cursor = screen.getCursorScreenPoint();
  if (!lastCursorPoint || cursor.x !== lastCursorPoint.x || cursor.y !== lastCursorPoint.y) {
    lastCursorPoint = cursor;
    lastCursorMovedAt = Date.now();
  }
  for (const item of remoteWindows.values()) {
    if (item.window.isDestroyed()) continue;
    if (item.dragging && Date.now() - (item.dragAt || 0) > 15000) { item.dragging = false; item.dragStart = null; }
    const bounds = item.window.getBounds();
    const overFigure = cursor.x >= bounds.x + visual.left && cursor.x <= bounds.x + visual.right &&
      cursor.y >= bounds.y + visual.top && cursor.y <= bounds.y + visual.bottom;
    const overTodo = item.todoBounds && cursor.x >= bounds.x + item.todoBounds.left && cursor.x <= bounds.x + item.todoBounds.right &&
      cursor.y >= bounds.y + item.todoBounds.top && cursor.y <= bounds.y + item.todoBounds.bottom;
    const note = item.noteRect;
    const overNote = note && cursor.x >= bounds.x + note.left && cursor.x < bounds.x + note.right && cursor.y >= bounds.y + note.top && cursor.y < bounds.y + note.bottom;
    const interactive = !!(overNote || (overFigure && Date.now() - lastCursorMovedAt < 1500) || overTodo);
    if (item.hovered !== interactive && !item.dragging) {
      item.hovered = interactive;
      item.window.setIgnoreMouseEvents(!interactive, { forward: true });
    }
    if (item.pinned || item.dragging || item.hovered || panelMode === 'note:' + item.id) continue;
    if (Date.now() >= item.nextTurn) { const direction = roamingVelocity(); item.vx = direction.x; item.vy = direction.y; item.nextTurn = Date.now() + 8000 + Math.random() * 16000; }
    [item.x, item.vx] = step(item.x, item.vx, b.minX, b.maxX);
    [item.y, item.vy] = step(item.y, item.vy, b.minY, b.maxY);
    const fitted = fitToDisplays(item.x, item.y, workAreas, visual);
    if (!placeWindow(item.window, fitted.x, fitted.y)) { item.x = item.window.getBounds().x; item.y = item.window.getBounds().y; item.vx = -(item.vx || 1.1); item.vy = -(item.vy || .6); }
    else updateRemoteTodoPlacement(item);
  }
}
function checkMeetings() {
  if (!remoteSession || !petWindow || petWindow.isDestroyed()) return;
  const own = petWindow.getBounds();
  for (const [id, item] of remoteWindows) {
    if (item.window.isDestroyed() || item.window.webContents.isLoading()) continue;
    const close = charactersMeet({ ...own, y: own.y + 300 }, item.window.getBounds(), data.size);
    if (!close) { meeting.delete(id); continue; }
    if (meeting.has(id)) continue;
    meeting.add(id);
    if (Date.now() - (lastHighfive.get(id) || 0) < 15000) continue;
    lastHighfive.set(id, Date.now());
    reaction = { type: 'highfive', id: randomUUID(), to: id, createdAt: Date.now() };
    petWindow.webContents.send('pet-reaction', 'highfive');
    void syncRemote();
  }
}
let sessionRecovery;
async function recoverRemoteSession(session) {
  if (remoteSession !== session) return;
  if (!sessionRecovery) sessionRecovery = (async () => {
    if (!session.pin) throw Object.assign(new Error('로그인이 만료됐어요. 아이디와 PIN으로 한 번 다시 로그인해 주세요.'), { loginRequired: true });
    const response = await fetch(REMOTE_URL + '/rpc/pet_login', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { apikey: REMOTE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_name: session.name, p_pin: session.pin })
    });
    if (!response.ok) throw new Error('로그인 서버 연결을 복구하지 못했어요. 잠시 후 다시 시도해 주세요.');
    const result = await response.json();
    if (result.error || result.member_id !== session.id || !result.session_token)
      throw Object.assign(new Error('로그인을 다시 확인해 주세요. 아이디와 PIN을 입력해 주세요.'), { loginRequired: true });
    if (remoteSession !== session) return;
    session.token = result.session_token;
    saveRemoteSession();
  })().finally(() => { sessionRecovery = null; });
  return sessionRecovery;
}
async function remoteApi(route, options = {}, retry = true) {
  const session = remoteSession;
  const response = await fetch(REMOTE_URL + route, { ...options, signal: options.signal || AbortSignal.timeout(15000), cache: 'no-store', headers: {
    apikey: REMOTE_KEY, Authorization: 'Bearer ' + REMOTE_KEY,
    'Content-Type': 'application/json', 'x-pet-session': remoteSession?.token || '',
    ...options.headers
  } });
  if (response.status === 401 && session && retry) {
    try { await recoverRemoteSession(session); }
    catch (error) {
      if (remoteSession === session && error.loginRequired) {
        remoteSession = null; saveRemoteSession(); remoteChecked = false;
        remoteError = error.message; broadcast();
      }
      throw error;
    }
    if (remoteSession === session) return remoteApi(route, options, false);
    throw new Error('다시 로그인해 주세요.');
  }
  if (!response.ok) throw new Error(response.status === 404 ? 'Supabase에 캐릭터 테이블을 먼저 설치해 주세요.' : `Supabase 오류 (${response.status})`);
  const body = await response.text();
  return body ? JSON.parse(body) : null;
}
const scheduleFields = { workStart: 'work_start', workEnd: 'work_end', lunchStart: 'lunch_start', lunchEnd: 'lunch_end' };
async function saveAccountSchedule() {
  if (!remoteSession) return;
  const values = Object.fromEntries(Object.entries(scheduleFields).map(([local, remote]) => [remote, data[local]]));
  await remoteApi('/pet_schedule?on_conflict=member_id', { method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ member_id: remoteSession.id, ...values }), signal: AbortSignal.timeout(8000) });
}
async function loadAccountSchedule() {
  if (!remoteSession) return;
  const rows = await remoteApi('/pet_schedule?select=work_start,work_end,lunch_start,lunch_end&member_id=eq.' + encodeURIComponent(remoteSession.id),
    { signal: AbortSignal.timeout(8000) });
  if (!rows?.length) { await saveAccountSchedule(); return; }
  for (const [local, remote] of Object.entries(scheduleFields))
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(rows[0][remote])) data[local] = rows[0][remote];
  saveData();
}
function loadRemoteSession() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return;
    remoteSession = JSON.parse(safeStorage.decryptString(fs.readFileSync(sessionPath())));
  } catch { remoteSession = null; }
}
function saveRemoteSession() {
  if (remoteSession && safeStorage.isEncryptionAvailable())
    fs.writeFileSync(sessionPath(), safeStorage.encryptString(JSON.stringify(remoteSession)));
  else fs.rmSync(sessionPath(), { force: true });
}
async function avatarData() {
  const file = visibleImagePath(displayImagePath());
  if (path.extname(file).toLowerCase() === '.gif') {
    const bytes = fs.readFileSync(file);
    const animated = `data:image/gif;base64,${bytes.toString('base64')}`;
    if (animated.length <= 200000) return animated;
  }
  const image = path.extname(file).toLowerCase() === '.gif'
    ? await nativeImage.createThumbnailFromPath(file, { width: 128, height: 128 }).catch(() => nativeImage.createEmpty())
    : nativeImage.createFromPath(file);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const scale = 128 / Math.max(width, height);
  const value = image.resize({ width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)), quality: 'good' }).toDataURL();
  return value.length <= 200000 ? value : null;
}
function poseData(file) {
  const image = nativeImage.createFromPath(visibleImagePath(file));
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const scale = Math.min(1, 128 / Math.max(width, height));
  const value = image.resize({ width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)), quality: 'good' }).toDataURL();
  return value.length <= 200000 ? value : null;
}
async function publishPoses() {
  if (!remoteSession) return;
  const account = remoteSession.id;
  const poses = (data.poseFilesByCharacter?.[data.currentCharacterId] || []).filter(name => /^pose-[\w-]+\.png$/.test(name) && fs.existsSync(posePath(name)))
    .map((name, slot) => ({ member_id: account, slot, image: poseData(posePath(name)) }));
  if (poses.some(pose => !pose.image)) throw new Error('친구에게 보낼 동작 PNG를 읽을 수 없어요.');
  await remoteApi('/pet_poses?member_id=eq.' + encodeURIComponent(account), { method: 'DELETE' });
  if (poses.length) await remoteApi('/pet_poses', { method: 'POST', body: JSON.stringify(poses) });
  data.poseRevision = randomUUID();
  saveData();
  await syncRemote();
}
function queuePosePublish() {
  poseSyncQueue = poseSyncQueue.then(publishPoses, publishPoses);
  return poseSyncQueue;
}
async function refreshFriendPoses(id, item, revision) {
  if (item.poseRevision === revision || item.loadingPoseRevision === revision) return;
  item.loadingPoseRevision = revision;
  try {
    const rows = revision ? await remoteApi('/pet_poses?select=slot,image&member_id=eq.' + encodeURIComponent(id) + '&order=slot.asc') : [];
    if (remoteWindows.get(id) !== item || item.loadingPoseRevision !== revision) return;
    item.poseRevision = revision;
    item.window.webContents.send('remote-poses', rows.map(row => row.image));
  } catch { /* 다음 동기화 때 재시도 */ }
  finally { if (item.loadingPoseRevision === revision) item.loadingPoseRevision = null; }
}
function showRemotePets(rows, fullSnapshot = true) {
  if (!remoteSession) return;
  const active = new Set();
  const area = selectedDisplay().workArea;
  for (const row of rows) {
    if (row.member_id === remoteSession?.id) continue;
    const observed = observedPresence.get(row.member_id);
    const now = Date.now();
    const changed = observed && observed.stamp !== row.updated_at;
    const seenAt = !fullSnapshot || changed ? now : observed?.seenAt ?? (Math.abs(now - Date.parse(row.updated_at)) <= 90000 ? now : 0);
    observedPresence.set(row.member_id, { stamp: row.updated_at, seenAt });
    if (!seenAt || now - seenAt > 90000) continue;
    active.add(row.member_id);
    onlineFriends.set(row.member_id, row);
    if (data.hiddenFriends?.includes(row.member_id)) continue;
    let item = remoteWindows.get(row.member_id);
    if (!item) {
      const x = area.x + Math.round(Math.random() * Math.max(0, area.width - 190));
      const y = area.y + Math.round(Math.random() * Math.max(0, area.height - 550));
      const window = makeWindow('other.html', { width: 190, height: 550, x, y, frame: false,
        transparent: true, alwaysOnTop: data.alwaysOnTop, skipTaskbar: true, resizable: false, hasShadow: false });
      item = { id: row.member_id, window, x, y, vx: 0, vy: 0, nextTurn: 0, hovered: false, dragging: false, pinned: false, todoBounds: null };
      remoteWindows.set(row.member_id, item);
      if (alignedSide) {

        const slots = new Set([...remoteWindows.values()].map(friend => friend.slot));
        let slot = 1;
        while (slots.has(slot)) slot++;
        item.slot = slot;
        item.pinned = true;
        const figure = homeSlot(area, data.size, slot, alignedSide);
        const visual = friendVisual();
        const place = fitToDisplays(figure.x - visual.left, figure.y - visual.top, workAreas, visual);
        Object.assign(item, place);
        placeWindow(window, place.x, place.y);
      }
      window.setIgnoreMouseEvents(true, { forward: true });
      window.webContents.on('context-menu', () => Menu.buildFromTemplate([
        { label: item.pinned ? '자동 이동 다시 켜기' : '여기에 고정', click: () => { item.pinned = !item.pinned; } },
        { label: '이 친구만 내 화면에서 숨기기', click: () => setFriendVisible(row.member_id, false) }
      ]).popup({ window }));
      window.webContents.once('did-finish-load', () => { window.webContents.send('remote-update', { ...row, displaySize: data.size }); showReaction(row, window); void refreshFriendPoses(row.member_id, item, row.public_tasks?.find(task => task.type === 'poses')?.revision || ''); });
    } else { item.window.webContents.send('remote-update', { ...row, displaySize: data.size }); showReaction(row, item.window); }
    if (item.window.webContents.isLoading() === false) void refreshFriendPoses(row.member_id, item, row.public_tasks?.find(task => task.type === 'poses')?.revision || '');
  }
  if (fullSnapshot) {
    for (const id of onlineFriends.keys()) if (!active.has(id)) onlineFriends.delete(id);
    const presentIds = new Set(rows.map(row => row.member_id));
    for (const id of observedPresence.keys()) if (!presentIds.has(id)) observedPresence.delete(id);
    for (const [id, item] of remoteWindows) if (!active.has(id)) { item.window.close(); remoteWindows.delete(id); meeting.delete(id); }
  } else for (const row of rows) if (row.member_id !== remoteSession?.id && !active.has(row.member_id)) {
    onlineFriends.delete(row.member_id);
    remoteWindows.get(row.member_id)?.window.close(); remoteWindows.delete(row.member_id); observedPresence.delete(row.member_id); meeting.delete(row.member_id);
  }
}
function setFriendVisible(id, visible) {
  if (!onlineFriends.has(id)) return;
  const hidden = new Set(data.hiddenFriends || []);
  if (visible) {
    hidden.delete(id);
  } else {
    hidden.add(id);
    remoteWindows.get(id)?.window.close();
    remoteWindows.delete(id);
    meeting.delete(id);
  }
  data.hiddenFriends = [...hidden];
  if (visible) showRemotePets([onlineFriends.get(id)], false);
  saveData();
}
function restoreFriends() {
  const hidden = data.hiddenFriends || [];
  data.hiddenFriends = [];
  showRemotePets(hidden.map(id => onlineFriends.get(id)).filter(Boolean), false);
  saveData();
}
ipcMain.on('friend-visibility', (event, id, visible) => {
  if (event.sender !== panelWindow?.webContents) return;
  if (id === null) restoreFriends();
  else setFriendVisible(id, visible === true);
});
function showReaction(row, window) {
  const events = Array.isArray(row.public_tasks) ? row.public_tasks.filter(task => task && task.type && Date.now() - Number(task.createdAt) < 30000) : [];
  for (const event of events) {
    if (seenReactions.get(row.member_id) === event.id) continue;
    seenReactions.set(row.member_id, event.id);
    if (event.type === 'glow') window.webContents.send('remote-reaction', 'glow');
    if (event.type === 'poke' && event.to === remoteSession?.id) petWindow?.webContents.send('pet-reaction', 'shake');
    if (event.type === 'highfive' && event.to === remoteSession?.id) {
      if (Date.now() - (lastHighfive.get(row.member_id) || 0) < 15000) continue;
      lastHighfive.set(row.member_id, Date.now());
      petWindow?.webContents.send('pet-reaction', 'highfive');
    }
  }
}
function syncRemote() {
  if (!remoteSyncQueue) remoteSyncQueue = sendRemote().finally(() => { remoteSyncQueue = null; });
  return remoteSyncQueue;
}
let friendSnapshotSession = null;
let lastFriendCheck = 0;
async function refreshFriends() {
  const session = remoteSession;
  if (!session) return;
  const rows = await remoteApi('/pet_presence?select=*');
  if (remoteSession !== session) return;
  showRemotePets(rows || []);
  friendSnapshotSession = session;
  lastFriendCheck = Date.now();
}
async function reconcileFriends(session) {
  // Older clients can update the database without sending a realtime event.
  const rows = await remoteApi('/pet_presence?select=member_id,updated_at');
  if (remoteSession !== session) return;
  const now = Date.now();
  const missing = [];
  const active = new Set();
  for (const row of rows || []) {
    if (row.member_id === session.id) continue;
    const observed = observedPresence.get(row.member_id);
    const changed = observed && observed.stamp !== row.updated_at;
    const seenAt = changed ? now : observed?.seenAt || Date.parse(row.updated_at);
    observedPresence.set(row.member_id, { stamp: row.updated_at, seenAt });
    if (!Number.isFinite(seenAt) || Math.abs(now - seenAt) > 90000) continue;
    active.add(row.member_id);
    if (!onlineFriends.has(row.member_id)) missing.push(row.member_id);
  }
  for (const id of onlineFriends.keys()) {
    if (active.has(id)) continue;
    remoteWindows.get(id)?.window.close();
    remoteWindows.delete(id);
    onlineFriends.delete(id);
    meeting.delete(id);
  }
  if (missing.length) {
    const ids = missing.map(id => '"' + id.replace(/["\\]/g, '\\$&') + '"').join(',');
    const details = await remoteApi('/pet_presence?select=*&member_id=in.' + encodeURIComponent('(' + ids + ')'));
    if (remoteSession === session) showRemotePets(details || [], false);
  }
  lastFriendCheck = now;
}
async function latestRelease() {
  const response = await fetch(RELEASE_API.replace(/\/latest$/, '?per_page=100'), { headers: { 'User-Agent': 'DeskBuddy' }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('GitHub 응답 오류');
  const releases = await response.json();
  const platform = process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : null;
  if (!platform) throw new Error('지원하지 않는 운영체제예요.');
  const release = releases.filter(item => !item.draft && !item.prerelease && /^v\d+\.\d+\.\d+$/.test(item.tag_name))
    .sort((a, b) => b.tag_name.localeCompare(a.tag_name, undefined, { numeric: true }))
    .find(item => item.assets?.some(asset => asset.name === `DeskBuddy-${platform}-${item.tag_name.slice(1)}.zip`));
  if (!release) throw new Error('이 운영체제의 배포 파일이 아직 없어요.');
  const latest = String(release.tag_name || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('버전 정보를 읽을 수 없어요.');
  const current = app.getVersion();
  return { current, latest, notes: String(release.body || '').slice(0, 1200), update: latest.localeCompare(current, undefined, { numeric: true }) > 0,
    asset: release.assets?.find(asset => asset.name === (process.platform === 'darwin'
      ? `DeskBuddy-Mac-${latest}.zip` : `DeskBuddy-Windows-${latest}.zip`)) };
}
async function cleanOldUpdates() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  const roots = [path.resolve(app.getPath('userData'), 'updates')];
  if (process.env.LOCALAPPDATA) roots.push(path.resolve(process.env.LOCALAPPDATA, 'Programs', 'DeskBuddy'));
  const current = path.resolve(path.dirname(process.execPath));
  // Only retire updater-owned version folders after the new app has started.
  if (!roots.includes(path.dirname(current)) || path.basename(current) !== 'v' + app.getVersion()) return;
  for (const root of roots) await cleanFolder(root);
  async function cleanFolder(root) {
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^v\d+\.\d+\.\d+$/.test(entry.name)) continue;
    const folder = path.resolve(root, entry.name);
    if (folder === current || path.dirname(folder) !== root) continue;
    if (entry.name.slice(1).localeCompare(app.getVersion(), undefined, { numeric: true }) >= 0) continue;
    try {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(folder, 'resources', 'app', 'package.json'), 'utf8'));
      if (pkg.name !== 'workbuddy-pet-prototype' || 'v' + pkg.version !== entry.name) continue;
      await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 2, retryDelay: 500 });
    } catch { /* Locked old app files are retried on the next launch. */ }
  }
  }
}
let installingUpdate = false;
async function installUpdate(release) {
  if (installingUpdate || !release.update || !release.asset) return;
  installingUpdate = true;
  try {
    data.lastUpdateNotes = release.notes || '';
    saveData();
    const folder = path.join(app.getPath('userData'), 'updates', `v${release.latest}`);
    if (process.platform === 'darwin') {
      fs.mkdirSync(folder, { recursive: true });
      const zip = path.join(folder, 'download.zip');
      await downloadVerified(release.asset, zip);
      const bundle = path.join(folder, 'DeskBuddy.app');
      await new Promise((resolve, reject) => execFile('/usr/bin/ditto', ['-x', '-k', zip, folder], error => error ? reject(error) : resolve()));
      const installedVersion = await new Promise((resolve, reject) => execFile('/usr/libexec/PlistBuddy',
        ['-c', 'Print :CFBundleShortVersionString', path.join(bundle, 'Contents', 'Info.plist')],
        (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
      if (installedVersion !== release.latest) throw new Error('다운로드한 Mac 버전이 일치하지 않아요.');
      fs.accessSync(path.join(bundle, 'Contents', 'MacOS', 'DeskBuddy'), fs.constants.X_OK);
      fs.rmSync(zip, { force: true });
      const userDataArgument = `--user-data-dir=${app.getPath('userData')}`;
      app.once('will-quit', () => spawn('/bin/sh', ['-c',
        'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open -n "$2" --args "$3"',
        'deskbuddy-update', String(process.pid), bundle, userDataArgument], { detached: true, stdio: 'ignore' }).unref());
      app.quit();
      return;
    }
    const exe = path.join(folder, 'DeskBuddy.exe');
    if (!fs.existsSync(exe)) {
      fs.mkdirSync(folder, { recursive: true });
      const zip = path.join(folder, 'download.zip');
      await downloadVerified(release.asset, zip);
      await new Promise((resolve, reject) => execFile('tar.exe', ['-xf', zip, '-C', folder],
      { windowsHide: true }, error => error ? reject(error) : resolve()));
      fs.rmSync(zip, { force: true });
    }
    if (!fs.existsSync(exe)) throw new Error('새 버전 실행 파일을 찾을 수 없어요.');
    const installed = JSON.parse(fs.readFileSync(path.join(path.dirname(exe), 'resources', 'app', 'package.json'), 'utf8'));
    if (installed.version !== release.latest) throw new Error('다운로드한 버전이 일치하지 않아요.');
    app.once('will-quit', () => spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true }).unref());
    app.quit();
  } catch (error) {
    const { response } = await dialog.showMessageBox({ type: 'warning', message: '자동 업데이트에 실패했어요.',
      detail: `${error.message}\n직접 다운로드할 수 있어요.`, buttons: ['다운로드 페이지 열기', '나중에'], defaultId: 0, cancelId: 1 });
    if (response === 0) void shell.openExternal(RELEASE_URL);
  } finally { installingUpdate = false; }
}
async function offerStartupUpdate() {
  if (!app.isPackaged || !['darwin', 'win32'].includes(process.platform)) return;
  if (process.platform === 'win32' && path.basename(process.execPath).toLowerCase() !== 'deskbuddy.exe') return;
  try {
    const release = await latestRelease();
    if (!release.update || !release.asset) return;
    await installUpdate(release);
  } catch { /* 인터넷이 없어도 기존 앱은 그대로 사용합니다. */ }
}
async function checkForRunningUpdate(force = false) {
  if (!app.isPackaged || (process.platform === 'win32' && path.basename(process.execPath).toLowerCase() !== 'deskbuddy.exe') || installingUpdate ||
      (!force && Date.now() - lastUpdateCheck < 60 * 1000)) return;
  lastUpdateCheck = Date.now();
  try {
    const release = await latestRelease();
    if (!release.update || !release.asset || ignoredRelease === release.latest) return;
    pendingRelease = release;
    showUpdateNotice(release.latest);
  } catch { /* 다음 확인 때 재시도합니다. */ }
}
function showUpdateNotice(version, done = false) {
  if (updateWindow && !updateWindow.isDestroyed()) return;
  const area = selectedDisplay().workArea;
  updateWindow = makeWindow('update.html', { width: 240, height: 158,
    x: area.x + 80, y: area.y + area.height - 164, frame: false, transparent: true,
    alwaysOnTop: true, skipTaskbar: true, resizable: false, hasShadow: false },
  { version, notes: done ? require('./release-notes.json').notes : pendingRelease?.notes || '', done: done ? '1' : '0', mac: process.platform === 'darwin' ? '1' : '0' });
  const notice = updateWindow;
  notice.on('closed', () => { if (updateWindow === notice) updateWindow = null; });
  if (done) setTimeout(() => { if (!notice.isDestroyed()) notice.close(); }, 8000);
}
async function sendRemote() {
  if (!remoteSession) return;
  const session = remoteSession;
  let publishError;
  let changed = false;
  try {
    const state = workState(new Date(), data);
    const payload = { member_id: session.id, name: session.name, avatar: await avatarData(), speech: data.speech || '',
      status: state,
      public_tasks: [...(data.shareTodos ? (data.tasks || []).filter(task => task.pinned || !task.done || task.completedAt === today()) : [])
        .map(task => ({ text: task.text, done: task.done })), { type: 'poses', revision: data.poseRevision || '', intervalSeconds: poseIntervalSecondsFor(data.currentCharacterId) },
        ...(data.sentDoodle ? [{ type: 'doodle', image: data.sentDoodle, revision: data.doodleRevision }] : []),
        { type: 'glow-color', color: data.glowColor },
        ...(data.speechExpiresAt ? [{ type: 'speech-expiry', expiresAt: data.speechExpiresAt }] : []),
        ...(reaction && Date.now() - reaction.createdAt < 30000 ? [reaction] : [])] };
    const snapshot = JSON.stringify(payload);
    changed = snapshot !== lastPublishedPresence;
    const updated_at = new Date().toISOString();
    let upsert = true;
    if (data.sentDoodle && lastPublishedPresence) {
      const previous = JSON.parse(lastPublishedPresence);
      if (previous.member_id === session.id && JSON.stringify(previous.public_tasks) === JSON.stringify(payload.public_tasks)) {
        const patch = { updated_at };
        for (const key of ['avatar', 'speech', 'status', 'name']) {
          if (previous[key] !== payload[key]) patch[key] = payload[key];
        }
        const rows = await remoteApi('/pet_presence?select=member_id&member_id=eq.' + encodeURIComponent(session.id), {
          method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(patch)
        });
        upsert = !rows?.length;
      }
    }
    if (upsert) await remoteApi('/pet_presence?on_conflict=member_id', { method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ ...payload, updated_at }) });
    lastPublishedPresence = snapshot;
    broadcastDeskBuddyEvent({ type: changed ? 'presence' : 'heartbeat', member_id: session.id });
  } catch (error) { publishError = error; }
  if (remoteSession !== session) return;
  try {
    if (friendSnapshotSession !== session) await refreshFriends();
    else if (Date.now() - lastFriendCheck >= 25000) await reconcileFriends(session);
    if (remoteSession !== session) return;
    remoteChecked = true;
    remoteError = publishError ? `내 접속 상태 전송 재시도 중: ${publishError.message}` : '';
  } catch (error) {
    if (remoteSession !== session) return;
    remoteChecked = false;
    remoteError = error.message;
  }
  broadcast();
}

function makeWindow(file, options, query) {
  const win = new BrowserWindow({
    show: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    ...options
  });
  win.on('show', () => keepOnTop(win));
  win.loadFile(path.join(__dirname, file), query ? { query } : undefined);
  win.webContents.once('did-finish-load', () => { if (charactersHidden && file === 'other.html') return; if (['pet.html', 'other.html', 'top.html', 'update.html'].includes(file)) win.showInactive(); else win.show(); });
  return win;
}
const overlayLevel = process.platform === 'win32' ? 'screen-saver' : 'floating';
function keepOnTop(win) {
  if (!win || win.isDestroyed() || !win.isVisible() || (win !== topWindow && win !== updateWindow && !data.alwaysOnTop)) return;
  win.setAlwaysOnTop(true, overlayLevel);
  win.moveTop();
}
function refreshAllOnTop(bringForward = false) {
  for (const win of [...[...remoteWindows.values()].map(item => item.window), petWindow, panelWindow, updateWindow, topWindow]) {
    if (!win || win.isDestroyed() || !win.isVisible()) continue;
    if (bringForward && !data.alwaysOnTop) win.moveTop();
    else keepOnTop(win);
  }
}
function watchWindowsForeground() {
  const executable = path.join(__dirname, 'foreground-watch.exe');
  if (process.platform !== 'win32' || !fs.existsSync(executable)) return;
  // The helper only reports foreground changes. Electron raises windows without activating them.
  foregroundWatcher = spawn(executable, [String(process.pid)], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  foregroundWatcher.on('error', () => {});
  foregroundWatcher.stdout.on('data', () => {
    if (!app.isReady()) return;
    refreshAllOnTop();
    if (guideWindow?.isVisible()) guideWindow.moveTop();
  });
}
function toggleAlignment(side) {
  if (alignedSide !== side) { arrangeHome(side); return; }
  alignedSide = undefined;
  const pets = [[petWindow, null], ...[...remoteWindows.values()].map(item => [item.window, item])];
  for (const [win, item] of pets) {
    if (!win || win.isDestroyed()) continue;
    const bounds = win.getBounds();
    const direction = roamingVelocity();
    if (item) {
      item.x = bounds.x; item.y = bounds.y;
      item.vx = direction.x; item.vy = direction.y;
      item.nextTurn = Date.now() + 8000 + Math.random() * 16000;
      item.pinned = false; item.dragging = false; item.hovered = false;
    } else {
      position = { x: bounds.x, y: bounds.y };
      velocity = direction;
      nextOwnTurn = Date.now() + 8000 + Math.random() * 16000;
    }
  }
  ownPinned = false; ownDragStart = null; dragging = false;
  data.ownPinned = false;

  saveData();
}
function arrangeHome(side = 'left') {
  charactersHidden = false;
  visibilityActivated = true;
  topWindow?.webContents.send('characters-hidden', false);
  const friends = [...remoteWindows.values()].filter(item => !item.window.isDestroyed());
  alignedSide = side;
  ownPinned = true;
  for (const item of friends) { item.pinned = true; item.dragging = false; item.dragStart = null; }
  const area = selectedDisplay().workArea;
  [petWindow, ...friends.map(item => item.window)].forEach((win, index) => {
    win.showInactive();
    const visual = win === petWindow ? ownVisual() : friendVisual();
    const figure = homeSlot(area, data.size, index, side);
    const place = fitToDisplays(figure.x - visual.left, figure.y - visual.top, workAreas, visual);
    if (placeWindow(win, place.x, place.y)) {
      if (win === petWindow) position = place;
      else { const item = friends.find(value => value.window === win); item.slot = index; item.x = place.x; item.y = place.y; }
    }
  });
}
function togglePanel(mode = 'tasks') {
  const file = mode === 'doodle' || mode.startsWith('note:') ? 'doodle.html' : mode === 'history' ? 'history.html' : mode === 'wardrobe' ? 'wardrobe.html' : 'panel.html';
  if (panelWindow && !panelWindow.isDestroyed()) {
    if (panelMode === mode) panelWindow.close();
    else {
      panelMode = mode;
      const bounds = panelBounds(mode);
      const { placement, ...windowBounds } = bounds;
      panelPlacement = placement;
      panelWindow.setBounds(windowBounds);
      panelWindow.loadFile(path.join(__dirname, file), { query: { mode, placement: bounds.placement } });
    }
    return;
  }
  const bounds = panelBounds(mode);
  const { placement, ...windowBounds } = bounds;
  panelMode = mode;
  panelPlacement = placement;
  panelWindow = makeWindow(file, { ...windowBounds,
    frame: false, transparent: true, alwaysOnTop: data.alwaysOnTop, skipTaskbar: true, resizable: false,
    hasShadow: false, title: '캐릭터 말풍선' }, { placement, mode });
  panelWindow.on('closed', () => { panelWindow = null; panelMode = null; panelPlacement = null; });
}
function panelBounds(mode) {
  if (mode === 'doodle' || mode.startsWith('note:')) {
    const friend = remoteWindows.get(mode.slice(5));
    const bounds = (friend?.window || petWindow).getBounds();
    const visual = friend ? friendVisual() : ownVisual();
    const center = Math.round(bounds.x + (visual.left + visual.right) / 2);
    const head = Math.round(bounds.y + visual.top);
    const area = screen.getDisplayNearestPoint({ x: center, y: head }).workArea;
    const size = Math.min(240, area.width, area.height);
    const space = friend?.speechHeight || (!friend ? ownSpeechHeight : 0);
    const above = head - space - size - 8;
    const y = above >= area.y ? above : bounds.y + visual.bottom + 5;
    return { width: size, height: size, x: Math.round(Math.max(area.x, Math.min(center - size / 2, area.x + area.width - size))),
      y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - size))), placement: above >= area.y ? 'above' : 'below' };
  }
  const { x, y } = petWindow.getBounds();
  const area = screen.getDisplayNearestPoint({ x: x + 120, y: y + 492 - data.size / 2 }).workArea;
  const width = mode === 'history' ? Math.min(620, area.width - 16) : mode === 'wardrobe' ? Math.min(420, area.width - 16) : mode === 'settings' ? 280 : 240;
  const height = Math.min(mode === 'tasks' ? 400 : mode === 'history' ? 650 : mode === 'wardrobe' ? 520 : mode === 'settings' ? 400 : 66, area.height - 16);
  const figureTop = y + 492 - data.size;
  const placement = figureTop - height - 8 >= area.y ? 'above' : 'below';
  return { width, height, placement,
    x: Math.round(Math.max(area.x, Math.min(x + 120 - width / 2, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(placement === 'above' ? figureTop - height - 8 : y + 200, area.y + area.height - height))) };
}
function resizePanelWindow(height) {
  if (!panelWindow || panelWindow.isDestroyed() || !['tasks', 'settings'].includes(panelMode)) return;
  const requested = Math.max(panelMode === 'settings' ? 240 : 200, Math.round(Number(height)));
  if (!Number.isFinite(requested)) return;
  const bounds = panelWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const next = resizeAnchoredPanel(bounds, area, requested, panelPlacement);
  if (next.height !== bounds.height || next.y !== bounds.y) panelWindow.setBounds(next);
}

app.on('second-instance', () => { refreshAllOnTop(true); });
app.whenReady().then(() => {
  if (!singleInstance) return;
  fs.rmSync(aiKeyPath(), { force: true });
  refreshWorkAreas();
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, () => { refreshWorkAreas(); refreshAllOnTop(); });
  for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, () => refreshAllOnTop());
  const firstInstall = !fs.existsSync(dataPath()) && !fs.existsSync(sessionPath());
  data = loadData();
  if (data.monitorId && !data.monitorHint) rememberMonitor(data.monitorId);
  if (process.argv.includes('--enable-auto-start')) data.autoLaunch = true;
  const updateCompleted = app.isPackaged && (data.lastVersion ? data.lastVersion !== app.getVersion() : data.sessions.length > 0);
  if (app.isPackaged) data.lastVersion = app.getVersion();
  try { syncWindowsStartup(); setTimeout(() => { void cleanOldUpdates(); }, 30000); } catch (error) { console.error(error); }
  if (fs.existsSync(imagePath()) && data.currentCharacterId === 'default') {
    const id = rememberCharacter(fs.readFileSync(imagePath()), '기존 캐릭터');
    if (data.poseFilesByCharacter.default?.length) {
      data.poseFilesByCharacter[id] = [...(data.poseFilesByCharacter[id] || []), ...data.poseFilesByCharacter.default];
      delete data.poseFilesByCharacter.default;
    }
    data.currentCharacterId = id;
    data.characterHistory.push({ id: data.currentCharacterId, at: Date.now() });
  }
  ownPinned = !!data.ownPinned;
  loadRemoteSession();
  data.sessions = (data.sessions || []).map(session => session.endedAt ? session : { ...session, endedAt: session.lastSeenAt });
  activeSession = { startedAt: Date.now(), lastSeenAt: Date.now() };
  data.sessions.push(activeSession);
  saveData();
  workTimer = setInterval(() => { activeSession.lastSeenAt = Date.now(); saveData(); }, 10000);
  if (data.speechExpiresAt && data.speechExpiresAt <= Date.now()) { data.speech = ''; data.speechExpiresAt = 0; saveData(); }
  else if (data.speechExpiresAt) scheduleSpeechClear();
  const area = selectedDisplay().workArea;
  lastDisplayId = selectedDisplay().id;
  position = { x: area.x + area.width - 290, y: area.y + area.height - 610 };
  petWindow = makeWindow('pet.html', { width: 240, height: 550, x: position.x, y: position.y,
    frame: false, transparent: true, alwaysOnTop: data.alwaysOnTop, skipTaskbar: true, resizable: false,
    hasShadow: false, icon: path.join(__dirname, 'default-character.png') });
  petWindow.setIgnoreMouseEvents(true, { forward: true });
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'default-character.png')).resize({ width: 32, height: 32 }));
  tray.setToolTip('DeskBuddy');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '숨긴 친구 모두 다시 표시', click: restoreFriends },
    { label: '캐릭터 맨 위로', click: () => { refreshAllOnTop(true); void checkForRunningUpdate(); } },
    { label: '설정', click: () => togglePanel('settings') },
    { label: '종료', click: () => app.quit() }
  ]));
  tray.on('click', () => { refreshAllOnTop(true); void checkForRunningUpdate(); });
  petWindow.on('restore', () => { refreshAllOnTop(true); void checkForRunningUpdate(); });
  petWindow.webContents.on('context-menu', () => {
    Menu.buildFromTemplate([
      { label: ownPinned ? '자동 이동 다시 켜기' : '여기에 고정', click: () => { ownPinned = !ownPinned; ownDragStart = null; dragging = false; data.ownPinned = ownPinned; saveData(); } },
      { label: '설정', click: () => togglePanel('settings') },
      { label: '종료', click: () => app.quit() }
    ]).popup({ window: petWindow });
  });
  topWindow = makeWindow('top.html', { width: 100, height: 32, x: area.x + 6, y: area.y + area.height - 38,
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, resizable: false, hasShadow: false });
  if (firstInstall) petWindow.webContents.once('did-finish-load', () => { showGuide(); });
  if (updateCompleted) showUpdateNotice(app.getVersion(), true);

  watchWindowsForeground();
  movement = setInterval(() => { updateOwnInput(); movePet(); moveRemotePets(); checkMeetings(); }, 60);
  remoteTimer = setInterval(syncRemote, 30000);
  if (remoteSession) { void loadAccountSchedule().catch(() => {}); syncRemote(); void queuePosePublish().catch(() => {}); }
  void offerStartupUpdate();
  if (app.isPackaged) stopReleaseEvents = listenForEvents(REMOTE_URL.replace('/rest/v1', ''), REMOTE_KEY, event => {
    if (event.type === 'release' && typeof event.version === 'string' && /^\d+\.\d+\.\d+$/.test(event.version) &&
        event.version.localeCompare(app.getVersion(), undefined, { numeric: true }) > 0 && event.version !== lastReleaseHint) {
      lastReleaseHint = event.version;
      void checkForRunningUpdate(true);
    }
    if (event.type === 'presence' && event.member_id && event.member_id !== remoteSession?.id)
      void remoteApi('/pet_presence?select=*&member_id=eq.' + encodeURIComponent(event.member_id)).then(rows => { showRemotePets(rows || [], false); broadcast(); }).catch(() => {});
    if (event.type === 'heartbeat' && event.member_id && event.member_id !== remoteSession?.id && !onlineFriends.has(event.member_id))
      void remoteApi('/pet_presence?select=*&member_id=eq.' + encodeURIComponent(event.member_id)).then(rows => { showRemotePets(rows || [], false); broadcast(); }).catch(() => {});
    if (event.type === 'heartbeat' && event.member_id && onlineFriends.has(event.member_id)) {
      const observed = observedPresence.get(event.member_id);
      if (observed) observed.seenAt = Date.now();
    }
  }, () => { friendSnapshotSession = null; void refreshFriends().catch(() => {}); });
});

ipcMain.handle('load', () => publicData());
ipcMain.handle('history-month', (_event, year, month) => {
  year = Number(year); month = Number(month);
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) return null;
  if (activeSession) activeSession.lastSeenAt = Date.now();
  const charactersById = new Map(wardrobeData().map(item => [item.id, item]));
  const count = new Date(year, month, 0).getDate();
  const days = Array.from({ length: count }, (_, index) => {
    const date = new Date(year, month - 1, index + 1);
    const key = `${year}-${String(month).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`;
    const characters = data.characterHistory.filter(item => {
      const changed = new Date(item.at);
      return changed.getFullYear() === year && changed.getMonth() + 1 === month && changed.getDate() === index + 1;
    }).map(item => charactersById.get(item.id)).filter(Boolean);
    return { day: index + 1, key, minutes: workMinutesForDay(date, data.sessions, data), characters,
      tasks: tasksForDay(key, data.tasks, data.taskHistory || [], today()) };
  });
  return { year, month, days, total: days.reduce((sum, day) => sum + day.minutes, 0) };
});
ipcMain.handle('check-update', async () => {
  try {
    const { current, latest, update } = await latestRelease();
    return { current, latest, update };
  } catch { throw new Error('최신 버전을 확인할 수 없어요. 인터넷 연결을 확인해 주세요.'); }
});
ipcMain.handle('install-update', async () => {
  const release = await latestRelease();
  if (release.update) await installUpdate(release);
});
ipcMain.on('open-release', () => { void shell.openExternal(RELEASE_URL); });
ipcMain.handle('choose-image', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'], filters: [{ name: 'PNG/JPG/GIF 이미지', extensions: ['png', 'jpg', 'jpeg', 'gif'] }] });
  if (result.canceled) return publicData();
  const images = result.filePaths.map(file => ({ bytes: imageBytes(file, true), label: path.parse(file).name }));
  const ids = images.map(image => rememberCharacter(image.bytes, image.label));
  return selectCharacter(ids[0]);
});
ipcMain.handle('activate-character', (_event, id) => selectCharacter(String(id)));
ipcMain.handle('delete-character', (_event, id) => {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('옷장에 없는 캐릭터예요.');
  const index = data.wardrobe.findIndex(item => item.id === id);
  if (index < 0) throw new Error('옷장에 없는 캐릭터예요.');
  const wasActive = data.currentCharacterId === id;
  if (wasActive) {
    fs.rmSync(imagePath(), { force: true });
    data.currentCharacterId = 'default';
    data.characterHistory.push({ id: 'default', at: Date.now() });
  }
  data.wardrobe.splice(index, 1);
  data.characterHistory = data.characterHistory.filter(item => item.id !== id);
  for (const name of data.poseFilesByCharacter[id] || []) fs.rmSync(posePath(name), { force: true });
  delete data.poseFilesByCharacter[id];
  delete data.poseIntervalSecondsByCharacter[id];
  fs.rmSync(wardrobePath(id), { force: true });
  saveData();
  if (wasActive && remoteSession) void queuePosePublish().catch(() => {});
  return publicData();
});
ipcMain.handle('add-poses', async (_event, id) => {
  if (!wardrobeData().some(item => item.id === id)) throw new Error('옷장에 없는 캐릭터예요.');
  const result = await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'], filters: [{ name: 'PNG/JPG 이미지', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (result.canceled) return publicData();
  const files = data.poseFilesByCharacter[id] ||= [];
  if (files.length + result.filePaths.length > 12) throw new Error('캐릭터당 동작 이미지는 최대 12개까지 올릴 수 있어요.');
  const images = result.filePaths.map(file => imageBytes(file));
  fs.mkdirSync(path.dirname(posePath('x')), { recursive: true });
  for (const image of images) {
    const name = `pose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
    fs.writeFileSync(posePath(name), image);
    files.push(name);
  }
  saveData();
  if (remoteSession && id === data.currentCharacterId) await queuePosePublish();
  return publicData();
});
ipcMain.handle('remove-pose', async (_event, id, name) => {
  const files = data.poseFilesByCharacter[id];
  if (!files?.includes(name)) return publicData();
  data.poseFilesByCharacter[id] = files.filter(item => item !== name);
  fs.rmSync(posePath(name), { force: true });
  saveData();
  if (remoteSession && id === data.currentCharacterId) await queuePosePublish();
  return publicData();
});
ipcMain.handle('set-pose-speed', (_event, id, direction) => {
  if (!wardrobeData().some(item => item.id === id) || ![-1, 1].includes(direction)) throw new Error('동작 속도를 바꿀 수 없어요.');
  const seconds = Math.max(2, Math.min(12, poseIntervalSecondsFor(id) - direction));
  data.poseIntervalSecondsByCharacter[id] = seconds;
  saveData();
  if (remoteSession && id === data.currentCharacterId) void syncRemote();
  return publicData();
});
ipcMain.handle('set-size', (_event, value) => {
  data.size = Math.max(40, Math.min(170, Number(value) || 130));
  for (const item of remoteWindows.values()) item.window.webContents.send('remote-size', data.size);
  saveData();
  return publicData();
});
ipcMain.handle('set-opacity', (_event, value) => {
  data.bubbleOpacity = Math.max(30, Math.min(100, Number(value) || 100));
  saveData();
  return publicData();
});
ipcMain.handle('set-tasks', (_event, tasks) => {
  if (!Array.isArray(tasks)) return publicData();
  const incoming = new Set(tasks.map(task => String(task.id)));
  data.taskHistory = [...(data.taskHistory || []), ...data.tasks.filter(task => task.done && !incoming.has(task.id)).map(task => ({ ...task, removedAt: today() }))];
  data.tasks = tasks.slice(0, 200).map(task => ({
    id: String(task.id).slice(0, 80),
    text: String(task.text).slice(0, 200),
    done: !!task.done,
    pinned: !!task.pinned,
    day: /^\d{4}-\d{2}-\d{2}$/.test(task.day) ? task.day : today(),
    completedAt: task.done ? (/^\d{4}-\d{2}-\d{2}$/.test(task.completedAt) ? task.completedAt : today()) : ''
  }));
  saveData();
  void syncRemote();
  return publicData();
});
ipcMain.handle('set-share-todos', (_event, value) => {
  data.shareTodos = !!value;
  saveData();
  void syncRemote();
  return publicData();
});
ipcMain.handle('set-memos', (_event, memos) => {
  if (!Array.isArray(memos)) return publicData();
  data.memos = memos.slice(0, 30).map(memo => ({ id: String(memo.id).slice(0, 80), text: String(memo.text).slice(0, 200) }));
  saveData();
  return publicData();
});
ipcMain.handle('set-settings', async (_event, settings) => {
  data.size = Math.max(40, Math.min(170, Number(settings.size) || 130));
  for (const item of remoteWindows.values()) item.window.webContents.send('remote-size', data.size);
  for (const key of ['workStart', 'workEnd', 'lunchStart', 'lunchEnd'])
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(settings[key])) data[key] = settings[key];
  const monitorChanged = String(data.monitorId || '') !== String(settings.monitorId || '');
  rememberMonitor(String(settings.monitorId || ''));
  positionControls();
  if (monitorChanged) arrangeHome();
  data.followMouse = !!settings.followMouse;
  data.alwaysOnTop = !!settings.alwaysOnTop;
  data.autoLaunch = process.platform === 'win32' && !!settings.autoLaunch;
  data.completedTodos = settings.completedTodos === 'hide' ? 'hide' : 'bottom';
  if (/^#[0-9a-fA-F]{6}$/.test(settings.glowColor)) data.glowColor = settings.glowColor;
  for (const win of [petWindow, panelWindow, ...[...remoteWindows.values()].map(item => item.window)])
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(data.alwaysOnTop, overlayLevel);
  if (data.alwaysOnTop) refreshAllOnTop();
  syncWindowsStartup();
  saveData();
  try { await saveAccountSchedule(); }
  catch { throw new Error('이 PC에는 저장했지만 계정에는 저장하지 못했어요. 인터넷 연결을 확인한 뒤 다시 저장해 주세요.'); }
  return publicData();
});
function scheduleSpeechClear() {
  clearTimeout(speechTimer);
  speechTimer = setTimeout(() => { data.speech = ''; data.speechExpiresAt = 0; saveData(); void syncRemote(); }, Math.max(0, data.speechExpiresAt + 550 - Date.now()));
}
ipcMain.handle('set-speech', (_event, text, temporary = false) => {
  data.speech = String(text || '').trim().slice(0, 80);
  data.speechExpiresAt = data.speech && temporary ? Date.now() + 10000 : 0;
  clearTimeout(speechTimer);
  if (data.speechExpiresAt) scheduleSpeechClear();
  saveData();
  return publicData();
});
ipcMain.on('toggle-panel', () => togglePanel('tasks'));
ipcMain.on('open-history', () => togglePanel('history'));
ipcMain.on('open-wardrobe', () => togglePanel('wardrobe'));
let ownSpeechHeight = 0;
ipcMain.on('doodle-layout', (event, rect, height) => {
  if (event.sender === petWindow?.webContents) ownSpeechHeight = Number(height) || 0;
  const friend = remoteItemFor(event.sender);
  if (friend) { friend.noteRect = rect; friend.speechHeight = Number(height) || 0; }
});
ipcMain.on('open-doodle', (event, edit) => {
  if (event.sender === petWindow?.webContents) togglePanel(edit ? 'doodle' : 'note:');
  else {
    const friend = remoteItemFor(event.sender);
    if (friend) togglePanel('note:' + friend.id);
  }
});
ipcMain.handle('read-doodle', event => {
  if (event.sender !== panelWindow?.webContents) return '';
  const friendId = panelMode?.startsWith('note:') && panelMode.slice(5);
  return friendId ? onlineFriends.get(friendId)?.public_tasks?.find(t => t.type === 'doodle')?.image || '' : data.sentDoodle || '';
});
ipcMain.handle('send-doodle', async (event, image) => {
  if (event.sender !== panelWindow?.webContents || panelMode !== 'doodle' || typeof image !== 'string' ||
      image.length > 160000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(image)) throw new Error('그림을 저장할 수 없어요.');
  data.sentDoodle = image;
  data.doodleRevision = randomUUID();
  saveData();
  if (remoteSession) {
    if (remoteSyncQueue) await remoteSyncQueue;
    void syncRemote();
  }
});
ipcMain.on('toggle-chat', () => togglePanel('chat'));
ipcMain.on('refresh-top', () => {
  const windows = [petWindow, panelWindow, ...[...remoteWindows.values()].map(item => item.window)];
  charactersHidden = visibilityActivated ? !charactersHidden : false;
  visibilityActivated = true;
  for (const window of windows) {
    if (!window || window.isDestroyed()) continue;
    if (charactersHidden) window.hide();
    else { window.showInactive(); window.moveTop(); }
  }
  if (!charactersHidden) refreshAllOnTop(true);
  topWindow?.webContents.send('characters-hidden', charactersHidden);
});
ipcMain.on('arrange-home', (_event, side) => toggleAlignment(side === 'right' ? 'right' : 'left'));
ipcMain.on('dismiss-update', () => { ignoredRelease = pendingRelease?.latest; updateWindow?.close(); });
ipcMain.handle('apply-available-update', async () => { if (pendingRelease) await installUpdate(pendingRelease); });
ipcMain.on('glow-pet', () => {
  reaction = { type: 'glow', id: randomUUID(), createdAt: Date.now() };
  petWindow?.webContents.send('pet-reaction', 'glow');
  void syncRemote();
});
ipcMain.on('poke-friend', event => {
  for (const [id, item] of remoteWindows) if (item.window.webContents === event.sender) {
    reaction = { type: 'poke', id: randomUUID(), to: id, createdAt: Date.now() };
    item.window.webContents.send('remote-reaction', 'shake');
    void syncRemote();
    break;
  }
});
ipcMain.on('resize-panel', (event, height) => {
  if (event.sender === panelWindow?.webContents) resizePanelWindow(height);
});
ipcMain.handle('connect-pet', async (_event, name, pin, register = false) => {
  name = String(name || '').trim();
  pin = String(pin || '');
  if (!name || name.length > 12 || !/^\d{6}$/.test(pin)) throw new Error('닉네임과 숫자 PIN 6자리를 입력해 주세요.');
  const response = await fetch(REMOTE_URL + (register ? '/rpc/pet_register' : '/rpc/pet_login'), { method: 'POST', headers: {
    apikey: REMOTE_KEY, Authorization: 'Bearer ' + REMOTE_KEY, 'Content-Type': 'application/json'
  }, body: JSON.stringify({ p_name: name, p_pin: pin }) });
  if (!response.ok) throw new Error('캐릭터 계정 연결에 실패했습니다.');
  const result = await response.json();
  if (result.error) throw new Error(result.error);
  remoteSession = { id: result.member_id, name: result.name, token: result.session_token, pin };
  saveRemoteSession();
  remoteChecked = false;
  remoteError = '';
  broadcast();
  await loadAccountSchedule();
  await syncRemote();
  await queuePosePublish();
  return publicData();
});
ipcMain.handle('disconnect-pet', async () => {
  await remoteSyncQueue;
  if (remoteSession) await remoteApi('/pet_presence?member_id=eq.' + encodeURIComponent(remoteSession.id), { method: 'DELETE' }).catch(() => {});
  remoteSession = null;
  saveRemoteSession();
  for (const item of remoteWindows.values()) item.window.close();
  remoteWindows.clear();
  onlineFriends.clear();
  observedPresence.clear();
  remoteChecked = false;
  remoteError = '';
  broadcast();
  return publicData();
});
ipcMain.on('hover-pet', (_event, value) => { paused = !!value; });
function remoteItemFor(sender) {
  for (const item of remoteWindows.values()) if (item.window.webContents === sender) return item;
}
ipcMain.on('remote-todo-bounds', (event, bounds) => {
  const item = remoteItemFor(event.sender);
  if (item) { item.todoBounds = bounds; updateRemoteTodoPlacement(item); }
});
function updateRemoteTodoPlacement(item) {
  if (!item.todoBounds) return;
  const bounds = item.window.getBounds();
  const figure = friendVisual();
  const area = screen.getDisplayNearestPoint({ x: bounds.x + 95, y: bounds.y + figure.top + data.size / 2 }).workArea;
  const placement = bounds.y + item.todoBounds.aboveTop < area.y + 8 ? 'below' : 'above';
  if (placement !== item.todoPlacement) {
    item.todoPlacement = placement;
    item.window.webContents.send('remote-todo-placement', placement);
  }
}
ipcMain.on('remote-drag-state', (event, value) => {
  const item = remoteItemFor(event.sender);
  if (!item) return;
  item.dragAt = Date.now(); item.dragging = !!value;
  if (item.dragging) { item.dragStart = item.window.getBounds(); item.window.setIgnoreMouseEvents(false); }
  else { item.dragStart = null; item.window.setIgnoreMouseEvents(!item.hovered, { forward: true }); }
});
ipcMain.on('remote-drag', (event, dx, dy) => {
  const item = remoteItemFor(event.sender);
  if (!item || !item.dragging || !item.dragStart || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  item.dragAt = Date.now();
  const visual = friendVisual();
  const b = envelope(workAreas, visual);
  const x = Math.max(b.minX, Math.min(b.maxX, item.dragStart.x + dx));
  const y = Math.max(b.minY, Math.min(b.maxY, item.dragStart.y + dy));
  const fitted = fitToDisplays(x, y, workAreas, visual);
  if (placeWindow(item.window, fitted.x, fitted.y)) { item.x = fitted.x; item.y = fitted.y; updateRemoteTodoPlacement(item); }
});
ipcMain.on('drag-pet-start', event => { if (event.sender === petWindow?.webContents) ownDragStart = petWindow.getBounds(); ownDragAt = Date.now(); });
ipcMain.on('drag-pet-end', event => { if (event.sender === petWindow?.webContents) ownDragStart = null; });
ipcMain.on('drag-pet', (event, dx, dy) => {
  if (event.sender !== petWindow?.webContents || !ownDragStart) return;
  if (!petWindow || petWindow.isDestroyed()) return;
  if (!Number.isFinite(Number(dx)) || !Number.isFinite(Number(dy))) return;
  if (panelWindow && !panelWindow.isDestroyed()) panelWindow.close();
  ownDragAt = Date.now(); dragging = true;
  const [x, y] = petWindow.getPosition();
  const b = petBounds();
  const candidate = { x: Math.max(b.minX, Math.min(b.maxX, ownDragStart.x + Number(dx))),
    y: Math.max(b.minY, Math.min(b.maxY, ownDragStart.y + Number(dy))) };
  position = fitToDisplays(candidate.x, candidate.y, workAreas, ownVisual());
  if (!placeWindow(petWindow, position.x, position.y)) position = { x, y };
  dragging = false;
});
let finishingQuit = false;
app.on('before-quit', event => {
  if (remoteSession && !finishingQuit) {
    event.preventDefault();
    finishingQuit = true;
    Promise.race([
      remoteApi('/pet_presence?member_id=eq.' + encodeURIComponent(remoteSession.id), { method: 'DELETE' }).catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 1200))
    ]).finally(() => { remoteSession = null; app.quit(); });
    return;
  }
  clearInterval(movement);
  clearInterval(workTimer);
  clearInterval(remoteTimer);
  foregroundWatcher?.kill();
  stopReleaseEvents?.();
  if (activeSession) { activeSession.endedAt = Date.now(); activeSession.lastSeenAt = activeSession.endedAt; saveData(); activeSession = null; }
});
app.on('window-all-closed', () => app.quit());





function friendNoteId(sender) { return [...remoteWindows].find(([, item]) => item.window.webContents === sender)?.[0]; }
ipcMain.handle('friend-note-load', event => {
  const id = friendNoteId(event.sender);
  if (!id) return '';
  try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'private-friend-notes.json'), 'utf8'))[id] || ''; } catch { return ''; }
});
ipcMain.handle('friend-note-save', (event, text) => {
  const id = friendNoteId(event.sender);
  if (!id || typeof text !== 'string') return;
  const file = path.join(app.getPath('userData'), 'private-friend-notes.json');
  let notes = {}; try { notes = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  notes[id] = text.slice(0, 1000);
  fs.writeFileSync(file, JSON.stringify(notes));
});




function showGuide() {
  if (guideWindow && !guideWindow.isDestroyed()) { guideWindow.show(); guideWindow.focus(); return; }
  const area = selectedDisplay().workArea;
  const width = Math.min(360, area.width), height = Math.min(710, area.height);
  guideWindow = makeWindow('guide.html', { width, height, x: area.x + Math.round((area.width-width)/2), y: area.y + Math.round((area.height-height)/2), frame:false, transparent:true, alwaysOnTop:true, skipTaskbar:true, resizable:false, hasShadow:false });
  guideWindow.on('closed', () => { guideWindow = null; });
}
ipcMain.on('open-guide', showGuide);
