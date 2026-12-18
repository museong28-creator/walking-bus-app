import {nextManeuver} from './navigation.js';
import {initAccountUI} from './account-ui.js';
import {initLoginGate} from './login-gate.js';
import {initFriendsUI} from './friends-ui.js';
import {initBusPilot, PILOT_STOP} from './bus-pilot.js';
import {DEFAULT_SPEED, SpeedTracker, robustPace, distance, pathDistance, projectOnRoute, etaSeconds, catchStatus, parseCoordinates} from './core.js';
import {SERVICES, getWalkingRoute, getWalkingRoutes, getRouteLamps, searchPlaces, getNearbyStops} from './services.js';
import {initMeetupUI} from './meetup-ui.js';
import {createMapAPI} from './map-adapter.js';
import {KAKAO_JAVASCRIPT_KEY} from './map-config.js';
import {SHARING_SERVER_ORIGIN} from './firebase-config.js';
import {createSheet} from './sheet.js';

const mapAPI = createMapAPI({key:KAKAO_JAVASCRIPT_KEY,leaflet:L});
const mapProvider = KAKAO_JAVASCRIPT_KEY.trim() ? 'Kakao' : 'OpenStreetMap';

const $ = id => document.getElementById(id);
const accountSession=initAccountUI();
$('map-provider-consent').textContent = `지도를 켜면 화면에 보이는 지역과 IP가 ${mapProvider} 지도 서버에 전달돼요.`;
$('onboarding-map').textContent = `${mapProvider} 지도 다시 켜기`;

const tracker = new SpeedTracker();
const calibration = {active:false, done:false, started:0, first:0, values:[], accuracy:null, message:'', lastSample:0};
// Store only the chosen pace, never coordinates or the recorded GPS samples.
const PACE_KEY = 'walking-pace-profile-v1';
function readPace() {
  try {
    const value = JSON.parse(window.localStorage.getItem(PACE_KEY));
    return value?.version === 1 && Number.isFinite(value.speed) && value.speed >= 0.4 && value.speed <= 3.5 && Number.isFinite(value.measuredAt) && value.measuredAt > 0 ? value : null;
  } catch { return null; }
}
function savePace() {
  try {
    window.localStorage.setItem(PACE_KEY, JSON.stringify({version:1,speed:state.baseSpeed,origin:state.speedOrigin,measuredAt:Date.now()}));
    return true;
  } catch { return false; }
}
// One minute of real walking. Longer than the old 30 seconds so a slow start or one GPS spike matters less.
const MEASURE_SECONDS = 60;
function calibrationReady() {
  const fresh = state.tracking && state.lastGoodFix && Date.now() - state.lastGoodFix <= 15000;
  return Boolean(calibration.active && !calibration.done && calibration.values.length >= 6 && calibration.lastSample - calibration.first >= MEASURE_SECONDS * 1000 && (fresh && tracker.status === 'measured' && tracker.current >= 0.4 || !state.tracking && calibration.readyAtStop));
}
function renderCalibration() {
  const active = calibration.active;
  const fresh = state.tracking && state.lastGoodFix && Date.now() - state.lastGoodFix <= 15000;
  const usable = fresh && tracker.status === 'measured' && tracker.current >= 0.4;
  const ready = calibrationReady();
  const stoppedReady = ready && !state.tracking;
  // The yellow header swaps its headline for the live speed readout while measuring.
  document.body?.classList.toggle('measuring', active || stoppedReady);
  $('onboarding-speed').textContent = calibration.done ? (state.baseSpeed * 3.6).toFixed(1) : stoppedReady ? (robustPace(calibration.values) * 3.6).toFixed(1) : usable && active ? (tracker.current * 3.6).toFixed(1) : '—';
  $('onboarding-speed').classList.toggle('empty', $('onboarding-speed').textContent === '—');
  $('onboarding-speed-label').textContent = calibration.done || stoppedReady ? '이번 측정 평균 속도' : '현재 보행 속도';
  $('onboarding-status').textContent = calibration.done ? '측정 완료' : state.gpsIssue ? '위치 확인 필요' : !active ? fresh ? '위치 확인 완료' : state.tracking ? '위치 확인 중' : '측정 준비' : !state.tracking ? '측정 중지' : !fresh ? '위치 신호 기다리는 중' : ready ? '이 속도를 사용할 수 있어요' : '내 걸음 측정 중';
  $('onboarding-pace').textContent = calibration.done ? '목적지를 정해볼까요?' : stoppedReady ? '측정한 평균 속도를 사용할 수 있어요' : usable && active ? 'GPS 기반 추정 속도' : '보행 표본을 기다려요';
  const elapsed = active && calibration.started ? Math.max(0, Math.floor(((state.tracking ? Date.now() : calibration.stopped) - calibration.started) / 1000)) : 0;
  $('onboarding-time').textContent = `${String(Math.floor(elapsed / 60)).padStart(2,'0')}:${String(elapsed % 60).padStart(2,'0')}`;
  $('onboarding-accuracy').textContent = calibration.accuracy === null ? '—' : `±${Math.round(calibration.accuracy)} m`;
  $('onboarding-finish').classList.toggle('hidden', !active || calibration.done || !state.tracking && !ready);
  $('onboarding-finish').disabled = !ready;
  $('onboarding-start').classList.toggle('hidden', active && state.tracking || calibration.done);
  $('onboarding-start').classList.toggle('ob-secondary', stoppedReady);
  $('onboarding-start').textContent = active ? '다시 측정하기' : '측정 시작';
  $('onboarding-stop').classList.toggle('hidden', !state.tracking);
  // Only seconds with usable walking samples count, so the dial stands still while the user does.
  const seconds = calibration.first ? Math.min(MEASURE_SECONDS, Math.floor((calibration.lastSample-calibration.first)/1000)) : 0;
  $('onboarding-progress').value = seconds;
  $('onboarding-countdown').textContent = ready ? '완료' : String(MEASURE_SECONDS - seconds);
  $('onboarding-progress-label').textContent = ready ? '이 속도를 사용할 수 있어요' : '초 남음';
  $('onboarding-dial').style?.setProperty?.('--progress', String(seconds / MEASURE_SECONDS));
  $('onboarding-distance').textContent = String(Math.round((calibration.values.length ? robustPace(calibration.values) : 0) * seconds));
  $('onboarding-recovery').classList.toggle('hidden', !state.gpsIssue);
  $('onboarding-problem').textContent = state.gpsIssue;
  if (calibration.message) $('onboarding-feedback').textContent = calibration.message;
}
function leaveOnboarding() {
  setMore(false);
  setPickingStart(false);
  calibration.active = false;
  if (!state.mapEnabled && !state.demo) $('map-gate').classList.remove('hidden');
  document.body?.classList.remove('onboarding');
  $('onboarding-card').classList.add('hidden');
  refreshMaps();
  window.scrollTo?.({top:0,behavior:'auto'});
}
function beginCalibration() {
  if (state.tracking) stopTracking();
  Object.assign(calibration,{active:true,done:false,started:Date.now(),readyAtStop:false,first:0,values:[],lastSample:0,accuracy:null,message:'내 위치를 찾고 있어요. 브라우저의 위치 권한을 허용해 주세요.'});
  $('onboarding-map-view').classList.toggle('hidden', !state.mapEnabled);
  startTracking(); renderCalibration();
  // The location map only appears while measuring, so it needs its size recalculated now.
  refreshMaps();
}
$('onboarding-start').addEventListener('click', beginCalibration);
$('onboarding-retry').addEventListener('click', beginCalibration);
$('onboarding-stop').addEventListener('click', () => {stopTracking(); notice(calibration.readyAtStop ? '측정을 멈췄어요. 측정한 평균 속도를 사용하거나 다시 측정할 수 있어요.' : '측정을 멈췄어요. 아직 보행 표본이 부족해요. 다시 측정하거나, 측정 없이 지도로 이동하세요.');render();});
$('onboarding-finish').addEventListener('click', () => {
  if (!calibrationReady()) return;
  state.baseSpeed = robustPace(calibration.values);
  $('base-speed').value = (state.baseSpeed * 3.6).toFixed(1);
  $('base-speed-value').textContent = `${(state.baseSpeed * 3.6).toFixed(1)} km/h`;
  calibration.done = true; state.speedOrigin = 'calibrated';
  calibration.message = `측정 완료! 평균 ${(state.baseSpeed * 3.6).toFixed(1)} km/h를 사용해요. 지도에서 목적지를 선택해 주세요. ${state.tracking ? '걷는 동안 최근 속도와 남은 도보 거리로 예상 시간을 갱신해요.' : '위치 측정을 멈춘 상태에서는 저장한 속도로 계산해요.'}`;
  const saved = savePace();
  leaveOnboarding();
  notice(calibration.message + (saved ? ' 이 기기에 속도를 저장했어요. 다음 방문에도 사용할 수 있어요.' : ' 기기에 저장할 수 없어 이번 화면에서만 사용해요. 브라우저의 저장 설정을 확인해 주세요.'));
  render();
});
$('onboarding-skip').addEventListener('click', () => {if (state.tracking) stopTracking();leaveOnboarding();render();});
// The map and routing work for anyone. Measuring and saving a personal pace needs an account,
// so the login screen appears only at that point and continues to the measurement afterwards.
let afterLogin = null, loginGate = null;
const LOGIN_REASONS = {
  pace: ['내 속도를 재려면 로그인이 필요해요', '측정한 속도를 내 계정으로 쓰기 위해서예요. 지도와 길찾기는 로그인 없이도 쓸 수 있어요.'],
  friends: ['친구를 추가하려면 로그인이 필요해요', '내 아이디(닉네임)와 친구 목록을 내 계정에 저장하기 위해서예요. 지도와 길찾기는 로그인 없이도 쓸 수 있어요.'],
};
function requireLogin(action, reason = 'pace') {
  if (accountSession.user) { action(); return; }
  afterLogin = action; setMore(false);
  [$('login-title').textContent, $('login-reason').textContent] = LOGIN_REASONS[reason] || LOGIN_REASONS.pace;
  document.body?.classList.add('locked');
  // Opening this card is the decision to sign in, so the login is prepared now and the button
  // opens the Google account window on its first tap.
  loginGate?.prepare();
}
function zoomMap(steps) { if (map.zoomBy) map.zoomBy(steps); else if (steps > 0) map.zoomIn?.(); else map.zoomOut?.(); }
$('zoom-in').addEventListener('click', () => zoomMap(1));
$('zoom-out').addEventListener('click', () => zoomMap(-1));
// Tapping the place name brings the destination itself into view, close up.
$('destination-name').addEventListener('click', event => {
  if (!state.destination) return;
  event?.stopPropagation?.(); setSheet(false); map.setView(state.destination.point,17);
});
$('login-cancel').addEventListener('click', () => { afterLogin = null; document.body?.classList.remove('locked'); refreshMaps(); });
$('recalibrate-button').addEventListener('click', () => requireLogin(startMeasuring));
$('measure-cta').addEventListener('click', () => requireLogin(startMeasuring));
function startMeasuring() {
  if (state.tracking) stopTracking();
  $('onboarding-skip').classList.remove('ob-primary'); $('onboarding-skip').textContent = '그만하기';
  $('onboarding-map-view').classList.toggle('hidden', !state.mapEnabled); calibration.accuracy = null;
  document.body?.classList.add('onboarding');$('onboarding-card').classList.remove('hidden');
  Object.assign(calibration,{done:false,active:false,readyAtStop:false,started:0,stopped:0,first:0,values:[],lastSample:0,accuracy:null,message:'측정하기를 누르면 새로운 표본으로 시작해요. 기존 속도는 새 측정을 완료할 때까지 유지돼요.'});
  tracker.reset();
  state.gpsIssue = ''; renderCalibration();refreshMaps();window.scrollTo?.({top:0,behavior:'smooth'});
}
// One page, three views that share the same map. The map fills the screen and a view is one
// white sheet over it, resting at three heights: 0 summary only, 1 key numbers and main buttons,
// 2 everything (explanations and rarely used settings). It is dragged, or moved by its tab.
let currentView = 'main', sheetLevel = 0;
// The destination that was just set. While it is kept here the map follows the sheet: whenever
// the sheet's top moves (new level, or messages that make it taller) the pin is panned back into
// view. Forgotten as soon as the user takes over the map or the sheet, or a route is fitted.
let revealTarget = null;
const sheet = createSheet({sheet:$('sheet'), scroll:$('sheet-scroll'), grip:$('sheet-grip'), board:$('sheet-board'), panel:$('journey-panel'),
  detail:() => $(`detail-${currentView}`), root:document.documentElement, onLevel:applyLevel,
  onLayout:() => revealPoint(), onDragStart:() => { revealTarget = null; }});
// Any touch, click, wheel or key on the map is the user moving it: it must not jump afterwards.
for (const type of ['pointerdown','touchstart','mousedown','wheel','keydown']) $('map').addEventListener(type, () => { revealTarget = null; }, {passive:true,capture:true});
function applyLevel(level) {
  sheetLevel = level;
  document.body?.classList.toggle('sheet-open', level > 0);
  document.body?.classList.toggle('sheet-full', level === 2);
}
function setLevel(level) { applyLevel(level); sheet.setLevel(level); }
function setSheet(open) { setLevel(open ? 1 : 0); }
// During the pace measurement "more" is a full-screen help page; on the map it is the full sheet.
function setMore(open) {
  if (document.body?.classList.contains('onboarding')) { document.body.classList.toggle('more-open', open); return; }
  document.body?.classList.remove('more-open');
  if (open) setLevel(2); else if (sheetLevel === 2) setLevel(1);
}
for (const name of ['main','bus','meet','ob']) {
  $(`more-${name}`).addEventListener('click', () => { setMore(true); if (name !== 'ob') sheet.reveal($(`detail-${name}`)); });
  $(`more-close-${name}`).addEventListener('click', () => setMore(false));
}
function showView(view, open = true) {
  currentView = view; document.body?.setAttribute?.('data-view', view);
  for (const name of ['main','bus','meet']) {
    if (name === view) $(`view-${name}`).setAttribute?.('aria-current','page');
    else $(`view-${name}`).removeAttribute?.('aria-current');
  }
  setSheet(open);
}
for (const name of ['main','bus','meet']) $(`view-${name}`).addEventListener('click', () => {
  // Leaving a pace measurement through the tabs keeps the previously saved pace.
  if (document.body?.classList.contains('onboarding')) { if (state.tracking) stopTracking(); leaveOnboarding(); render(); }
  showView(name, !(sheetLevel > 0 && currentView === name));
});
$('view-main').setAttribute?.('aria-current','page');
// Only present behind the full-height sheet, where a tap on the sliver of map means "back to the map".
$('sheet-scrim').addEventListener('click', () => setSheet(false));
$('sheet-board').addEventListener('click', event => {
  if (event?.target?.id === 'clear-destination') return;
  setSheet(sheetLevel === 0);
});
$('sheet-grip').addEventListener('click', () => setLevel((sheetLevel + 1) % 3));
// The message strip is part of the sheet; tapping it puts it away.
$('notice').addEventListener('click', () => notice());
// Agreements to send coordinates or search words to the routing and search services. Asked once
// on this device; only the yes is stored, never what was searched or routed.
const CONSENT_KEY = 'walking-consents-v1';
function readConsent(kind) { try { return JSON.parse(window.localStorage.getItem(CONSENT_KEY))?.[kind] === true; } catch { return false; } }
function saveConsent(kind) {
  try { const all = JSON.parse(window.localStorage.getItem(CONSENT_KEY)) || {}; all[kind] = true; window.localStorage.setItem(CONSENT_KEY, JSON.stringify(all)); } catch {}
}
const state = {start:null, position:null, destination:null, route:null, routes:[], selectedRoute:0, lampResults:null, lampBusy:false, lampMessage:'등록 가로등 정보는 별도로 조회해요. 실제 밝기/점등 상태는 알 수 없어요.', tracking:false, watchId:null, watchEpoch:0,
  routeConsent:readConsent('route'), searchConsent:readConsent('search'), autoRoute:false,
  speedOrigin:'default', baseSpeed:4.3 / 3.6, mapEnabled:false, pickingStart:false, demo:false, demoProgress:0, demoSpeed:DEFAULT_SPEED,
  busArrival:null, requestEpoch:0, routeBusy:false, stopBusy:false, lastGoodFix:0, trackingStarted:0, gpsIssue:'', wakeLock:null};
let routeController, searchController, stopController, lampController;
const consentQueue = [];
let meetingUI = null, busPilotUI = null;
let lastTick = Date.now();

// Where the map opens before any position is known: the campus this service is used around.
const HOME_VIEW = PILOT_STOP.point;
const map = mapAPI.map('map', {zoomControl:false, attributionControl:true}).setView([...HOME_VIEW],16);
const tiles = mapAPI.tileLayer(SERVICES.tiles, {maxZoom:19, attribution:'© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'});
const pathLayer = mapAPI.layerGroup().addTo(map), markerLayer = mapAPI.layerGroup().addTo(map), stopLayer = mapAPI.layerGroup().addTo(map);
const calibrationMap = mapAPI.map('onboarding-map-view',{zoomControl:false,attributionControl:true}).setView([...HOME_VIEW],16);
const calibrationLayer = mapAPI.layerGroup().addTo(calibrationMap);
const pilotLayer = mapAPI.layerGroup().addTo(map);
const calibrationTiles = mapAPI.tileLayer(SERVICES.tiles,{maxZoom:19,attribution:'© OpenStreetMap contributors'});
function refreshMaps() {
  const refresh = () => { sheet.layout(); map.invalidateSize?.(); calibrationMap.invalidateSize?.(); };
  refresh();
  window.requestAnimationFrame?.(refresh);
}
window.addEventListener('resize', refreshMaps);
function showCalibrationLocation(point, accuracy) {
  if (!document.body?.classList.contains('onboarding')) return;
  $('onboarding-map-view').classList.toggle('hidden', !state.mapEnabled);
  $('onboarding-map-status').textContent = state.mapEnabled ? `내 위치 / GPS 오차 약 ${Math.round(accuracy)}m` : `내 위치를 찾았어요 (오차 약 ${Math.round(accuracy)}m). 지도 배경은 아래 버튼으로 켜 주세요.`;
  calibrationMap.invalidateSize?.(); calibrationMap.setView(point,accuracy > 40 ? 14 : 17);
  calibrationLayer.clearLayers(); marker(point,'current',`내 위치 / GPS 오차 약 ${Math.round(accuracy)}m`).addTo(calibrationLayer);
}


// Messages live under the summary card. A collapsed sheet rises to half when one appears, the same
// way as for a new destination: not under a finger, not in demo mode or the pace measurement.
function raiseSheet() {
  if (sheetLevel === 0 && !sheet.dragging && !state.demo && !document.body?.classList.contains('onboarding')) setLevel(1);
}
function notice(message = '') {
  if (calibration.active && message) {calibration.message = message; $('onboarding-feedback').textContent = message;}
  // Only a message that appears raises the sheet. One that is already showing (same or updated
  // text, such as a changing GPS accuracy) does not pull a sheet back up that the user put away.
  const appears = Boolean(message) && !$('notice').textContent;
  $('notice').textContent = message; $('notice').classList.toggle('hidden', !message); sheet.layout(true);
  if (appears) raiseSheet();
}
// Pans the map, without zooming, just far enough that the destination just set (revealTarget) is
// neither under the sheet nor under the search box and chips. Does nothing when it can be seen.
function revealPoint() {
  // sheet.layout() also runs while this module is still loading, before the map exists.
  if (!revealTarget || !state.mapEnabled) return;
  const at = map.latLngToContainerPoint?.(revealTarget), sheetTop = $('sheet').offsetTop, width = $('map').offsetWidth;
  if (!at || !Number.isFinite(at.x) || !Number.isFinite(at.y) || !Number.isFinite(sheetTop) || !width) return;
  // The sheet's own top is the lower edge of the chip row; its visible part is sheet.height tall.
  const margin = 40, visibleTop = sheetTop + $('sheet').offsetHeight - sheet.height;
  // With the sheet (nearly) all the way up there is no map left to show the pin in.
  if (visibleTop - sheetTop < 24) return;
  // A band too low for both margins holds the pin in its middle.
  const roomy = visibleTop - sheetTop >= 2 * margin, middle = (sheetTop + visibleTop) / 2;
  const top = roomy ? sheetTop + margin : middle, bottom = roomy ? visibleTop - margin : middle;
  const left = Math.min(margin, width / 2), right = Math.max(left, width - margin);
  const dx = at.x < left ? at.x - left : at.x > right ? at.x - right : 0, dy = at.y < top ? at.y - top : at.y > bottom ? at.y - bottom : 0;
  if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) map.panBy([dx,dy]);
}
function shortDistance(meters) { return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`; }
function formatTime(timestamp) { return new Intl.DateTimeFormat('ko-KR', {hour:'numeric',minute:'2-digit'}).format(timestamp); }
function coordinateLabel(point) { return `${point[0].toFixed(5)}, ${point[1].toFixed(5)}`; }
function marker(point, kind, label) {
  const icon = mapAPI.divIcon({className:`point-marker ${kind}`,html:'<div></div>',iconSize:[22,22],iconAnchor:[11,11]});
  const item = mapAPI.marker(point,{icon,keyboard:true,alt:label});
  const content = document.createElement('span'); content.textContent = label;
  return item.bindPopup(content);
}
function draw() {
  pathLayer.clearLayers(); markerLayer.clearLayers();
  if (state.route) {
    // A dark casing under a bright core keeps the chosen route readable on any map background.
    // Only the chosen route is drawn: a thin white edge under one solid line. Other candidates
    // stay in the comparison list instead of crossing the map.
    mapAPI.polyline(state.route.points,{color:'#FFFFFF',weight:9,opacity:.95,lineCap:'round',lineJoin:'round'}).addTo(pathLayer);
    mapAPI.polyline(state.route.points,{color:'#6B3FE4',weight:5,opacity:1,lineCap:'round',lineJoin:'round'}).addTo(pathLayer);
  }
  else if (state.position && state.destination) mapAPI.polyline([state.position,state.destination.point],{color:'#6B3FE4',weight:3,dashArray:'2 8',opacity:.55,lineCap:'round'}).addTo(pathLayer);
  if (state.position) marker(state.position,'current',state.demo ? '가상 현재 위치' : state.tracking ? '현재 위치' : '설정한 출발지').addTo(markerLayer);
  if (state.destination) marker(state.destination.point,'destination',state.destination.name).addTo(markerLayer);
}
function fitMap() {
  // A fitted route decides the view. Without one the pin still has to stay clear of the sheet.
  if (state.route) revealTarget = null;
  const points = state.route?.points || [state.position,state.destination?.point].filter(Boolean);
  // Keep the route clear of the search box and chips above and of the sheet below. The map
  // itself already ends where the collapsed sheet begins.
  if (points.length > 1) map.fitBounds(mapAPI.latLngBounds(points),{paddingTopLeft:[50,120],paddingBottomRight:[50,Math.max(40,sheet.height - sheet.peek + 56)],maxZoom:17});
  else if (points.length) map.setView(points[0],16);
}
function clearRequests() {
  state.requestEpoch++;
  lampController?.abort(); state.routes = []; state.lampResults = null; state.lampBusy = false; state.lampMessage = '등록 가로등 정보는 별도로 조회해요. 실제 밝기/점등 상태는 알 수 없어요.';
  routeController?.abort(); stopController?.abort(); searchController?.abort();
  state.routeBusy = false; state.stopBusy = false;
  $('search-button').disabled = false;
  $('search-results').classList.add('hidden');
  while (consentQueue.length) finishConsent(false);
}
function showConsent() {
  const {title,text,footnote} = consentQueue[0];
  $('consent-title').textContent = title; $('consent-copy').textContent = text;
  $('consent-footnote').textContent = footnote;
  if (!$('consent-dialog').open) $('consent-dialog').showModal();
}
// A second request while one is open waits its turn. Answering "no" on the user's behalf would
// make the later action (for example starting location sharing) silently do nothing.
function askConsent(title, text, footnote = '이 요청을 진행할 때만 연결해요. 이 앱은 GPS 이동 기록을 저장하지 않아요. 외부 서비스의 로그 정책은 별도로 적용돼요.') {
  return new Promise(resolve => {
    consentQueue.push({title,text,footnote,resolve});
    if (consentQueue.length === 1) showConsent();
  });
}
function finishConsent(allowed) {
  const current = consentQueue.shift();
  if (!current) return;
  if (consentQueue.length) showConsent();
  else if ($('consent-dialog').open) $('consent-dialog').close();
  current.resolve(allowed);
}
$('consent-allow').addEventListener('click', () => finishConsent(true));
$('consent-cancel').addEventListener('click', () => finishConsent(false));
$('consent-dialog').addEventListener('cancel', event => { event.preventDefault(); finishConsent(false); });

function enableMap() {
  if (state.mapEnabled) return;
  // Agreeing once unlocks the rest of the first-visit flow, even if the map itself then fails to load.
  document.body?.classList.add('map-agreed');
  tileWarning = false; state.mapEnabled = true; $('onboarding-map-view').classList.remove('hidden'); $('onboarding-map').classList.add('hidden'); $('onboarding-map-status').textContent = '온라인 지도를 불러오고 있어요. 위치 측정 후 내 위치로 이동해요.'; calibrationTiles.addTo(calibrationMap); tiles.addTo(map); $('map-gate').classList.add('hidden');
  $('map-caption').textContent = state.position ? `지도: ${mapProvider} / 실제 현장 상황과 다를 수 있어요` : '초기 지도: 대구대 / 현재 위치가 아니에요';
  refreshMaps();
}
$('enable-map').addEventListener('click', enableMap);
$('onboarding-map').addEventListener('click', () => { enableMap(); if (!state.tracking) startTracking(); });
$('disable-map').addEventListener('click', () => {
  tiles.remove(); calibrationTiles.remove(); state.mapEnabled = false; $('onboarding-map').classList.remove('hidden'); $('onboarding-map-view').classList.add('hidden');
  $('map-caption').textContent = '온라인 지도 꺼짐 / 새 지도 타일을 요청하지 않아요';
  if (!state.demo) $('map-gate').classList.remove('hidden');
  notice('온라인 지도를 껐어요. 이미 요청한 지도 타일은 브라우저에 남을 수 있어요.');
});
let tileWarning = false;
function mapLoadError(error) {
  $('onboarding-map-status').textContent = '지도를 불러오지 못했어요. 네트워크를 확인한 뒤 지도 켜기를 다시 눌러 주세요. 속도 측정은 지도 연결과 별도로 사용할 수 있어요.';
  if (mapProvider === 'Kakao') {
    tiles.remove(); calibrationTiles.remove(); state.mapEnabled = false; $('onboarding-map').classList.remove('hidden'); $('onboarding-map-view').classList.add('hidden');
    if (!state.demo) $('map-gate').classList.remove('hidden');
    $('map-caption').textContent = 'Kakao 지도 연결 실패 / 지도 켜기로 다시 시도할 수 있어요';
  }
  if (!tileWarning) { tileWarning = true; notice(error?.message || '지도 타일을 불러오지 못했어요. 네트워크를 확인하거나 좌표 입력을 사용해 주세요.'); }
}
tiles.on('tileerror', mapLoadError);
calibrationTiles.on('tileerror', mapLoadError);

function setPickingStart(picking) {
  state.pickingStart = picking;
  $('set-start').setAttribute?.('aria-pressed', String(picking));
  $('set-destination').setAttribute?.('aria-pressed', String(!picking));
  $('map').setAttribute?.('aria-label', picking ? '지도. 누르면 출발지로 지정됩니다.' : '지도. 누르면 목적지로 지정됩니다.');
  $('set-start').textContent = '출발지 지정';
  $('map-tip').textContent = picking ? '출발지 선택 중 / 지도를 눌러 주세요' : '목적지 선택 중 / 원하는 곳을 눌러 주세요';
}
function setDestination(point, name, source = '지도에서 선택한 지점') {
  // Search, stops and shared destinations must also leave start-picking mode.
  // An open sheet stays open: only a tap on the map (or its tab) closes it.
  revealTarget = null;
  setMore(false);
  setPickingStart(false);
  meetingUI?.destinationChanged(point);
  clearRequests(); state.destination = {point,name,source}; state.route = null; state.busArrival = null;
  $('destination-name').textContent = name;
  $('destination-detail').textContent = `${source} / ${coordinateLabel(point)}`;
  $('clear-destination').classList.remove('hidden');
  $('search-results').classList.add('hidden');
  $('map-tip').textContent = state.position ? '목적지를 정했어요. 도보 경로를 찾아보세요' : '출발지를 정하거나 내 위치로 걷기를 시작하세요';
  notice(); draw(); render();
  // Present consent immediately, but send no coordinates until the user agrees.
  if (state.demo || document.body?.classList.contains('onboarding')) return;
  // A collapsed sheet rises to show the new place's buttons, unless a finger is moving it.
  // Keep the new pin in view above the sheet: now, and while the sheet still settles.
  revealTarget = point;
  raiseSheet(); revealPoint();
  if (state.position) void findRoute();
  // No start yet: locate the user and route as soon as the first accurate fix arrives.
  else if (state.tracking) state.autoRoute = true;
  else locateForRoute();
}
$('clear-destination').addEventListener('click', () => {
  revealTarget = null;
  meetingUI?.destinationChanged(null);
  if (state.demo) exitDemo();
  clearRequests(); setPickingStart(false); state.destination = null; state.route = null; state.busArrival = null; state.autoRoute = false; routeLocateEpoch++;
  $('destination-name').textContent = '지도에서 목적지를 선택해 주세요';
  $('destination-detail').textContent = '장소 검색이나 좌표 입력도 가능해요';
  $('clear-destination').classList.add('hidden'); $('map-tip').textContent = '지도를 눌러 목적지를 정하세요';
  draw(); render();
});
map.on('click', event => {
  if (state.demo) { notice('가상 체험 중이에요. 체험을 종료하면 목적지를 바꿀 수 있어요.'); return; }
  const point = [event.latlng.lat,event.latlng.lng];
  if (state.pickingStart) {
    stopTracking(); clearRequests(); tracker.reset();
    // A start point chosen by hand replaces GPS: an earlier GPS failure must not keep blocking the walking time.
    state.gpsIssue = '';
    routeLocateEpoch++;
    state.start = point; state.position = point; state.route = null; state.autoRoute = false; setPickingStart(false);
    $('set-start').textContent = '출발지 지정';
    draw(); render();
    // With a destination already chosen there is nothing left to ask: work out the route now.
    if (state.destination) { $('map-tip').textContent = '출발지를 정했어요. 도보 경로를 찾아요'; notice(); void findRoute(); }
    else { $('map-tip').textContent = '이제 지도에서 목적지를 선택해 주세요'; notice('출발지를 정했어요. 이제 지도에서 목적지를 눌러 주세요.'); }
  } else setDestination(point,'지도에서 선택한 목적지');
});
$('set-start').addEventListener('click', () => {
  if (state.demo) exitDemo();
  setPickingStart(!state.pickingStart);
  if (!state.mapEnabled) notice('온라인 지도를 켠 뒤 출발지를 선택해 주세요. 위치 정보 전송 없이 체험할 수도 있어요.');
});
$('set-destination').addEventListener('click', () => {
  if (state.demo) exitDemo();
  setPickingStart(false);
  notice(state.mapEnabled ? '지도에서 원하는 곳을 누르거나 위 검색창에서 목적지를 찾아 주세요.' : '온라인 지도를 켜면 목적지를 지도에서 고를 수 있어요. 검색창에 좌표를 직접 입력해도 돼요.');
});
$('fit-map').addEventListener('click', () => { setSheet(false); fitMap(); });

let searchComposing = false;
$('search-input').addEventListener('compositionstart', () => { searchComposing = true; });
$('search-input').addEventListener('compositionend', () => { searchComposing = false; });
$('search-input').addEventListener('keydown', event => {
  // Enter used to finish a Korean syllable must not submit an unfinished query.
  if (event.key === 'Enter' && (event.isComposing || searchComposing || event.keyCode === 229)) event.preventDefault();
});
$('search-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (searchComposing || event.isComposing) return;
  const query = $('search-input').value.trim().normalize('NFC');
  if (!query) return;
  if (state.demo) exitDemo();
  const coordinates = parseCoordinates(query);
  if (coordinates) { setDestination(coordinates,'좌표로 정한 목적지','직접 입력'); map.setView(coordinates,16); return; }
  // Asked once per visit, like routing: typing a place should lead straight to results.
  if (!state.searchConsent) {
    if (!(await askConsent('장소 이름 검색', `입력한 검색어 “${query}”를 ${mapAPI.searchPlaces ? 'Kakao 장소 검색 (dapi.kakao.com)' : 'Nominatim (nominatim.openstreetmap.org)'}에 보내요. 현재 GPS 위치는 보내지 않아요. 검색어에 집 주소 등 개인정보가 포함될 수 있어요. 이 기기에서는 다시 묻지 않아요.`))) return;
    state.searchConsent = true; saveConsent('search');
  }
  searchController?.abort(); searchController = new AbortController();
  const controller = searchController, epoch = state.requestEpoch;
  $('search-button').disabled = true; notice('장소를 찾고 있어요…');
  try {
    const results = await (mapAPI.searchPlaces ? mapAPI.searchPlaces(query, controller.signal) : searchPlaces(query, controller.signal));
    if (epoch !== state.requestEpoch || controller.signal.aborted) return;
    $('search-results').replaceChildren();
    for (const result of results) {
      const li = document.createElement('li'), button = document.createElement('button'), name = document.createElement('strong');
      // Place name in bold, the address on its own grey line. A result that is one long
      // "name, street, district, …" string is split for display only: the destination keeps the full name.
      const cut = result.address ? -1 : result.name.indexOf(', ');
      const address = result.address || (cut > 0 ? result.name.slice(cut + 2) : '');
      button.type = 'button'; name.textContent = cut > 0 ? result.name.slice(0,cut) : result.name; button.append(name);
      if (address) { const line = document.createElement('small'); line.textContent = address; button.append(line); }
      button.addEventListener('click', () => { setDestination(result.point,result.name,result.source || 'Nominatim 검색'); map.setView(result.point,16); });
      li.append(button); $('search-results').append(li);
    }
    $('search-results').classList.toggle('hidden',results.length === 0);
    notice(results.length ? '' : '검색 결과가 없어요. 더 구체적인 주소, 지도 선택 또는 위도, 경도를 사용해 주세요.');
  } catch (error) { if (!controller.signal.aborted) notice(`검색을 완료하지 못했어요. ${error.message}`); }
  finally { if (controller === searchController) $('search-button').disabled = false; }
});
document.addEventListener('keydown', event => { if (event.key === 'Escape') $('search-results').classList.add('hidden'); });
// The ✕ in the search box exists only while there is something to clear.
function syncSearchClear() { $('search-clear').classList.toggle('hidden', !$('search-input').value); }
$('search-input').addEventListener('input', syncSearchClear);
$('search-clear').addEventListener('click', () => {
  // A search still on its way must not open its results after the box was emptied.
  const searching = $('search-button').disabled;
  searchController?.abort();
  if (searching) { $('search-button').disabled = false; notice(); }
  $('search-input').value = ''; syncSearchClear();
  $('search-results').classList.add('hidden');
  $('search-input').focus?.();
});
syncSearchClear();

async function requestWakeLock(epoch) {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      const lock = await navigator.wakeLock.request('screen');
      if (!state.tracking || epoch !== state.watchEpoch) { await lock.release(); return; }
      state.wakeLock = lock;
      lock.addEventListener('release', () => { if (state.wakeLock === lock) state.wakeLock = null; });
    }
  } catch { if (state.tracking && epoch === state.watchEpoch && !state.autoRoute) $('gps-note').textContent = '화면 자동 잠금을 막지 못했어요. 화면을 켜 두세요. 잠그거나 앱을 전환하면 측정이 중지돼요.'; }
}
function stopTracking() {
  if (state.tracking) calibration.readyAtStop = calibrationReady();
  calibration.stopped = Date.now();
  if (calibration.active && !calibration.done) calibration.message = '측정을 멈췄어요. 다시 측정하기를 누르면 새 표본으로 시작해요.';
  meetingUI?.pauseSharing('위치 측정이 중지되어 공유도 중지했어요.');
  state.watchEpoch++;
  if (state.watchId !== null) navigator.geolocation?.clearWatch(state.watchId);
  state.watchId = null; state.tracking = false;
  state.wakeLock?.release().catch(() => {}); state.wakeLock = null;
  $('gps-button').innerHTML = '내 위치로 걷기 시작';
}
function startTracking() {
  if (state.tracking) return;
  if (!window.isSecureContext) { notice('위치 측정에는 HTTPS가 필요해요. GitHub Pages 주소 또는 localhost에서 열어 주세요.'); return; }
  if (!navigator.geolocation) { notice('이 브라우저는 위치 측정을 지원하지 않아요. 지도에서 출발지를 직접 정할 수 있어요.'); return; }
  if (state.demo) exitDemo();
  tracker.reset(); state.lastGoodFix = 0; state.trackingStarted = Date.now(); state.gpsIssue = ''; state.tracking = true;
  const watchEpoch = ++state.watchEpoch;
  $('gps-button').innerHTML = '걷기 측정 멈추기';
  $('gps-note').textContent = 'GPS는 기본적으로 이 기기에서 처리해요. 온라인 지도에는 표시 지역이 전달되고, 친구 위치 공유는 별도 동의 후 켜요.';
  notice('브라우저의 위치 권한을 허용해 주세요. 처음에는 정확한 위치를 잡는 데 시간이 걸릴 수 있어요.');
  render(); requestWakeLock(watchEpoch);
  let centered = false;
  try {
    state.watchId = navigator.geolocation.watchPosition(position => {
      if (!state.tracking || watchEpoch !== state.watchEpoch) return;
      if (Date.now() - position.timestamp > 15000 || position.timestamp > Date.now() + 5000) { notice('오래된 위치 정보가 도착했어요. 새 GPS 신호를 기다리고 있어요.'); render(); return; }
      const coords = position.coords;
      calibration.accuracy = Number.isFinite(coords.accuracy) ? coords.accuracy : null;
      const valid = tracker.ingest({latitude:coords.latitude,longitude:coords.longitude,accuracy:coords.accuracy,speed:coords.speed,timestamp:position.timestamp});
      if (!valid) {
        if (calibration.active && coords.accuracy > 40 && coords.accuracy <= 1000 && Number.isFinite(coords.latitude) && Number.isFinite(coords.longitude) && Math.abs(coords.latitude) <= 90 && Math.abs(coords.longitude) <= 180) {
          showCalibrationLocation([coords.latitude,coords.longitude],coords.accuracy);
          markerLayer.clearLayers(); marker([coords.latitude,coords.longitude],'current','대략적인 위치 / 속도 측정에는 사용하지 않아요').addTo(markerLayer);
          map.setView([coords.latitude,coords.longitude],14); $('map-gate').classList.add('hidden');
          $('map-caption').textContent = `대략적인 위치 / 오차 약 ${Math.round(coords.accuracy)}m / 속도 측정 보류`;
        }
        // Waiting for a location only to start a route (typical on a computer or indoors):
        // say what to do instead of leaving the destination without a route.
        if (state.autoRoute && !calibration.active) notice(`현재 위치가 정확하지 않아요(오차 약 ${Math.round(coords.accuracy)}m). 위의 "출발지 지정"을 누른 뒤 지도에서 출발지를 직접 골라 주세요.`);
        else notice(`GPS 정확도가 낮거나 위치가 튀었어요. 탁 트인 곳에서 잠시 기다려 주세요. (오차 약 ${Math.round(coords.accuracy)}m)`);
        render(); return; }
      state.position = [coords.latitude,coords.longitude]; state.lastGoodFix = position.timestamp; state.gpsIssue = '';
      // One automatic request for a destination chosen before the location was known. Never repeated while walking.
      if (state.autoRoute) { state.autoRoute = false; if (state.destination && !state.route) void findRoute(); }
      showCalibrationLocation(state.position,coords.accuracy);
      if (calibration.active && !calibration.done) {
        const sample = tracker.samples.at(-1);
        if (tracker.status === 'measured' && sample && sample.value >= 0.4 && sample.value <= 3.5 && sample.timestamp > calibration.lastSample) {
          if (calibration.lastSample && sample.timestamp - calibration.lastSample > 15000) { calibration.values = []; calibration.first = 0; }
          if (!calibration.first) calibration.first = sample.timestamp;
          calibration.lastSample = sample.timestamp; calibration.values.push(sample.value);
        }
        calibration.message = tracker.status === 'stopped' ? '멈춰 있어요. 안전한 곳에서 평소처럼 다시 걸어주세요.' : '위치를 찾았어요. 화면을 켠 채 평소처럼 걸어주세요. 온라인 지도를 켜면 지도 배경과 내 위치를 함께 볼 수 있어요.';
        $('map-gate').classList.add('hidden');
      }
      if (!state.start) state.start = state.position;
      if (!centered) { map.setView(state.position,16); centered = true; }
      $('map-caption').textContent = `${state.mapEnabled ? mapProvider : '지도 타일 꺼짐'} / GPS 오차 약 ${Math.round(coords.accuracy)}m`;
      notice(tracker.status === 'too-fast' ? '보행 속도 범위를 벗어났어요. 걷기로 돌아오면 다시 측정해요.' : '');
      draw(); render();
    }, error => {
      if (!state.tracking || watchEpoch !== state.watchEpoch) return;
      if (error.code === 1) {
        stopTracking(); notice('위치 권한이 허용되지 않았어요. Safari의 이 웹사이트 위치 권한을 바꾸거나 지도에서 출발지를 직접 정해 주세요.');
        state.gpsIssue = '위치 권한이 꺼져 있어요. Safari의 이 웹사이트 위치 권한을 허용한 뒤 다시 시도하거나 속도를 직접 입력해 주세요.';
      } else {
        state.gpsIssue = error.code === 3 ? '위치 측정 시간이 초과됐어요. 탁 트인 곳에서 다시 시도하거나 속도를 직접 입력해 주세요.' : '지금 위치를 확인할 수 없어요. 위치 서비스를 확인한 뒤 다시 시도해 주세요.';
        notice(state.gpsIssue);
      }
      render();
    }, {enableHighAccuracy:true,maximumAge:0,timeout:20000});
  } catch { stopTracking(); notice('위치 측정을 시작하지 못했어요. 브라우저 위치 권한을 확인해 주세요.'); render(); }
}
$('gps-button').addEventListener('click', () => {
  if (state.tracking) { stopTracking(); notice('측정을 멈췄어요. 현재 위치는 마지막 측정 지점이며, ETA는 설정 속도 기준이에요.'); render(); }
  else startTracking();
});
let locateEpoch = 0, locating = false, locateTimer;
function locationStatus(message) {
  $('map-location-status').textContent = message;
  $('map-location-status').classList.toggle('hidden', !message);
}
function finishLocate(message = '') {
  locating = false; clearTimeout(locateTimer);
  $('locate-me').disabled = false; $('locate-me').textContent = '내 위치';
  locationStatus(message);
}
function cancelLocate() { locateEpoch++; finishLocate(); }
// A destination was chosen before the start is known. Ask for the position once: no walking session,
// no screen lock, no "stop measuring" button. A rough fix is good enough to start a route from; a
// poor one, a refusal or a timeout all end in the same advice, which is to pick the start by hand.
const ROUTE_START_ACCURACY = 100;
const PICK_START_HINT = '위의 "출발지 지정"을 누른 뒤 지도에서 출발지를 직접 골라 주세요.';
let routeLocateEpoch = 0;
function locateForRoute() {
  const epoch = ++routeLocateEpoch, waiting = () => epoch === routeLocateEpoch && state.destination && !state.position && !state.tracking;
  if (!window.isSecureContext || !navigator.geolocation) { notice(`이 브라우저에서는 현재 위치를 확인할 수 없어요. ${PICK_START_HINT}`); return; }
  $('map-tip').textContent = '현재 위치를 확인하고 있어요';
  const give = message => { if (waiting()) { routeLocateEpoch++; notice(`${message} ${PICK_START_HINT}`); render(); } };
  const timer = setTimeout(() => give('현재 위치를 확인하는 데 시간이 너무 오래 걸려요.'), 12000);
  try {
    navigator.geolocation.getCurrentPosition(position => {
      clearTimeout(timer);
      if (!waiting()) return;
      const c = position.coords, point = [c.latitude,c.longitude];
      if (!point.every(Number.isFinite) || Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180 || !Number.isFinite(c.accuracy) || c.accuracy < 0) { give('현재 위치를 확인하지 못했어요.'); return; }
      if (c.accuracy > ROUTE_START_ACCURACY) { give(`현재 위치가 정확하지 않아요(오차 약 ${Math.round(c.accuracy)}m).`); return; }
      routeLocateEpoch++;
      state.position = point; state.start = point; state.gpsIssue = '';
      draw(); render(); void findRoute();
    }, error => { clearTimeout(timer); give(error?.code === 1 ? '위치 권한이 꺼져 있어요.' : '현재 위치를 확인하지 못했어요.'); }, {enableHighAccuracy:true,maximumAge:5000,timeout:10000});
  } catch { clearTimeout(timer); give('현재 위치를 확인하지 못했어요.'); }
}
$('locate-me').addEventListener('click', async () => {
  if (locating) return;
  if (state.demo) exitDemo();
  if (!window.isSecureContext || !navigator.geolocation) { locationStatus('위치 확인을 지원하는 브라우저의 HTTPS 페이지에서 열어 주세요.'); return; }
  if (!state.mapEnabled) {
    if (!(await askConsent('내 위치를 지도에서 보기', `위치 권한을 요청하고 ${mapProvider} 지도에 현재 위치를 표시해요. 지도 서버에는 표시 지역과 IP가 전달돼요. 이동 기록은 저장하지 않아요.`))) return;
    enableMap();
  }
  setPickingStart(false);
  // A manually picked start is never presented as the current GPS position.
  if (state.tracking && state.lastGoodFix && Date.now()-state.lastGoodFix <= 15000 && !state.gpsIssue && !['inaccurate','jump','too-fast'].includes(tracker.status)) {
    map.setView(state.position,17); locationStatus('현재 GPS 위치로 이동했어요.'); return;
  }
  locating = true; const epoch = ++locateEpoch;
  $('locate-me').disabled = true; $('locate-me').textContent = '위치 확인 중';
  locationStatus('현재 위치를 확인하고 있어요. 위치 권한을 허용해 주세요.');
  locateTimer = setTimeout(() => { if (epoch === locateEpoch) { locateEpoch++; finishLocate('위치 확인 시간이 초과됐어요. 실외에서 위치 권한과 정확한 위치 설정을 확인한 뒤 다시 눌러 주세요.'); } },20000);
  try {
    navigator.geolocation.getCurrentPosition(position => {
      if (epoch !== locateEpoch) return;
      const c = position.coords, point = [c.latitude,c.longitude];
      if (!point.every(Number.isFinite) || Math.abs(point[0])>90 || Math.abs(point[1])>180 || !Number.isFinite(c.accuracy) || c.accuracy<0 || c.accuracy>40 || Date.now()-position.timestamp>15000 || position.timestamp>Date.now()+5000) {
        finishLocate('정확한 현재 위치를 확인하지 못했어요. 실외에서 다시 눌러 주세요.'); return;
      }
      // Preserve a running speed tracker and its freshest accepted location.
      if (!state.tracking) { state.position=point; state.start=point; state.lastGoodFix=position.timestamp; state.gpsIssue=''; draw(); render(); }
      map.setView(point,17);
      $('map-caption').textContent = `GPS로 확인한 위치 / 오차 약 ${Math.round(c.accuracy)}m`;
      finishLocate(`현재 위치로 이동했어요. 오차 약 ${Math.round(c.accuracy)}m예요.`);
    },error => {
      if (epoch !== locateEpoch) return;
      finishLocate(error.code===1 ? '위치 권한이 꺼져 있어요. Safari의 웹사이트 위치 권한을 허용한 뒤 다시 눌러 주세요.' : '현재 위치를 확인하지 못했어요. 실외에서 다시 눌러 주세요.');
    },{enableHighAccuracy:true,maximumAge:0,timeout:18000});
  } catch { finishLocate('위치 확인을 시작하지 못했어요. 브라우저 위치 설정을 확인해 주세요.'); }
});
window.addEventListener('pagehide', cancelLocate);
document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible' && locating) cancelLocate(); });
// Do not silently turn a lost live GPS session into a saved-pace estimate.
function checkGpsWait(now) {
  if (!state.tracking) return;
  const missingFix = now - (state.lastGoodFix || state.trackingStarted) >= 25000;
  const missingSpeed = calibration.active ? !calibrationReady() && now - calibration.started >= 180000 : tracker.current === null && now-state.trackingStarted >= 45000;
  if (!missingFix && !missingSpeed) return;
  stopTracking();
  // Waiting only to start a route: the way forward is to pick the start point, not to retry outdoors.
  const waitingToRoute = !calibration.active && state.destination && !state.route;
  state.gpsIssue = missingFix ? waitingToRoute ? '25초 동안 정확한 위치를 받지 못했어요. 위의 "출발지 지정"을 누른 뒤 지도에서 출발지를 직접 골라 주세요.' : '25초 동안 정확한 위치를 받지 못했어요. 실외에서 위치 권한과 정확한 위치 설정을 확인한 뒤 다시 시도해 주세요.' : '충분한 보행 표본을 모으지 못했어요. 탁 트인 곳에서 다시 측정하거나 속도를 직접 입력해 주세요.';
  // The recovery box already shows this text with its buttons: a second copy as a notice only repeats it.
  notice(); render();
}
$('gps-retry').addEventListener('click', () => { stopTracking(); startTracking(); });
$('gps-use-saved').addEventListener('click', () => {
  stopTracking(); state.gpsIssue = '';
  notice('마지막 확인 위치와 저장한 속도로 계산해요. 이동에 따른 갱신은 걷기 시작을 다시 눌러 주세요.'); render();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' && state.tracking) {
    stopTracking(); notice('화면 잠금 또는 앱 전환으로 측정을 멈췄어요. 다시 걷기 시작을 눌러 주세요.'); render();
  }
  lastTick = Date.now();
});
window.addEventListener('pagehide', stopTracking);

async function findRoute() {
  if (!state.position || !state.destination || state.routeBusy || state.demo) return;
  const epoch = state.requestEpoch, start = [...state.position], end = [...state.destination.point];
  // Asked once per visit. After that a new destination shows its walking time immediately.
  if (!state.routeConsent) {
    if (!(await askConsent('실제 도보 경로 찾기', '선택한 출발지와 목적지의 정확한 좌표를 FOSSGIS 도보 경로 서버 (routing.openstreetmap.de)에 보내요. 현재 위치를 출발지로 쓰면 현재 위치 좌표가 전송돼요. 이동 중에는 경로 서버로 자동 전송하지 않아요.'))) return;
    state.routeConsent = true; saveConsent('route');
  }
  if (epoch !== state.requestEpoch) return;
  lampController?.abort(); state.lampResults = null; state.lampBusy = false; state.lampMessage = '등록 가로등 정보는 별도로 조회해요. 실제 밝기/점등 상태는 알 수 없어요.';
  routeController?.abort(); routeController = new AbortController(); const controller = routeController;
  state.routeBusy = true; render(); notice('보행로를 따라가는 경로를 찾고 있어요…');
  try {
    const routes = await getWalkingRoutes(start,end,controller.signal);
    if (epoch !== state.requestEpoch || controller.signal.aborted) return;
    // Keep only provider geometry and distance. Unverified straight connectors are not walking paths.
    state.routes = routes.map(route => ({...route, endpointGap:Math.max(distance(start,route.points[0]),distance(end,route.points.at(-1)))})).sort((a,b)=>a.distance-b.distance);
    state.selectedRoute = 0; state.route = state.routes[0];
    const route = state.route;
    $('map-tip').textContent = '내 걸음 속도에 맞춰 도착 시간이 달라져요';
    notice(route.snapDistance > 20 ? `선택한 지점과 보행로 사이에 최대 ${Math.round(route.snapDistance)}m 차이가 있어요. 연결 구간과 실제 출입구를 확인해 주세요.` : '');
    // Show the route itself: the panel drops to its summary line (walking time) so the map is free.
    if (currentView === 'main') setSheet(false);
    draw(); fitMap();
  } catch (error) {
    if (!controller.signal.aborted) { state.route = null; state.routes = []; draw(); notice(`도보 경로를 불러오지 못했어요. ${error.name === 'AbortError' ? '경로 서비스 응답 시간이 초과됐어요. 잠시 후 다시 시도해 주세요.' : error.message} 점선은 직선거리일 뿐, 도보 경로나 ETA가 아니에요.`); }
  } finally { if (controller === routeController) { state.routeBusy = false; render(); } }
}
$('route-button').addEventListener('click', findRoute);

let selectedStop = null;
function showStop(stop) {
  selectedStop = stop;
  $('stop-name').textContent = stop.name;
  $('stop-detail').textContent = `OpenStreetMap 정류장 / 지도 데이터 ID ${stop.id} / 직선 ${shortDistance(stop.distance)}`;
  $('stop-dialog').showModal();
}
$('stop-close').addEventListener('click', () => { $('stop-dialog').close(); selectedStop = null; });
$('stop-dialog').addEventListener('cancel', () => { selectedStop = null; });
$('stop-walk').addEventListener('click', () => {
  const stop = selectedStop; if (!stop) return;
  $('stop-dialog').close(); selectedStop = null;
  setDestination(stop.point, stop.name, 'OSM 버스 정류장'); fitMap();
});
async function findStops() {
  if (state.demo) { notice('체험 중에는 가상 위치를 외부로 보내지 않아요. 체험을 종료하고 출발지를 정해 주세요.'); return; }
  if (!state.position) { notice('주변 정류장을 찾으려면 먼저 내 위치를 확인하거나 출발지를 정해 주세요.'); return; }
  if (state.stopBusy) return;
  const epoch = state.requestEpoch, position = [...state.position];
  if (!(await askConsent('주변 정류장 검색', '출발지 또는 현재 위치의 정확한 좌표를 Overpass (overpass-api.de)에 보내 주변 700m의 OpenStreetMap 정류장을 찾아요. 모든 정류장을 포함하지 않으며, 버스 도착정보는 제공하지 않아요.'))) return;
  if (epoch !== state.requestEpoch) return;
  stopController?.abort(); stopController = new AbortController(); const controller = stopController;
  state.stopBusy = true; render(); notice('주변 정류장을 찾고 있어요…');
  try {
    const stops = (await getNearbyStops(position,controller.signal)).map(stop => ({...stop,distance:distance(position,stop.point)})).sort((a,b) => a.distance - b.distance).slice(0,8);
    if (epoch !== state.requestEpoch || controller.signal.aborted) return;
    $('stop-results').replaceChildren(); stopLayer.clearLayers();
    for (const stop of stops) {
      const choose = () => showStop(stop);
      const button = document.createElement('button'), name = document.createElement('span'), meters = document.createElement('small');
      name.textContent = stop.name; meters.textContent = `직선 ${shortDistance(stop.distance)}`;
      button.append(name,meters); button.addEventListener('click',choose); $('stop-results').append(button);
      marker(stop.point,'stop',stop.name).on('click',choose).addTo(stopLayer);
    }
    $('stop-results').classList.toggle('hidden',stops.length === 0);
    notice(stops.length ? '지도나 목록에서 정류장을 누르면 정보를 볼 수 있어요. 실제 버스 위치/도착 시간은 아직 연결되지 않았어요. 같은 이름이어도 방향이 다를 수 있으니 탑승 방향을 확인해 주세요.' : '700m 안에서 등록된 정류장을 찾지 못했어요. 정류장이 있어도 데이터에 누락될 수 있어요.');
  } catch (error) { if (!controller.signal.aborted) notice(`정류장을 불러오지 못했어요. ${error.name === 'AbortError' ? '정류장 서비스 응답 시간이 초과됐어요. 잠시 후 다시 눌러 주세요. 정류장이 없다는 뜻은 아니에요.' : error.message}`); }
  finally { if (controller === stopController) { state.stopBusy = false; render(); } }
}
$('stops-button').addEventListener('click', findStops);
$('map-stops').addEventListener('click', () => { showView('bus'); setMore(true); sheet.reveal($('stops-button')); return findStops(); });

$('bus-form').addEventListener('submit', event => {
  event.preventDefault();
  const minutes = Number($('bus-minutes').value);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 180) { notice('1~180분 사이의 버스 도착 시간을 입력해 주세요.'); return; }
  if (!state.destination) { notice('먼저 탑승할 정류장을 목적지로 정해 주세요. 지도에서 직접 선택해도 돼요.'); return; }
  state.busArrival = Date.now() + minutes * 60000;
  meetingUI?.useBusTime?.(state.busArrival);
  notice('직접 입력한 시간과 현재 목적지까지의 도보 시간을 비교해요. 실제 버스 도착정보와 탑승 보장을 의미하지 않아요.'); render();
});
function setManualPace(kmh) {
  if (!Number.isFinite(kmh) || kmh < 1.5 || kmh > 7) return false;
  state.speedOrigin = 'manual';
  state.baseSpeed = kmh / 3.6;
  $('base-speed').value = kmh.toFixed(1);
  $('base-speed-value').textContent = `${kmh.toFixed(1)} km/h`;
  const saved = savePace();
  notice(saved ? '직접 정한 속도를 이 기기에 저장했어요. 걷기 측정 중에는 최근 GPS 속도를 우선 사용해요.' : '속도를 적용했지만 기기에 저장할 수 없어요. 브라우저 저장 설정을 확인해 주세요.');
  render();
  return true;
}
$('base-speed').addEventListener('input', () => setManualPace(Number($('base-speed').value)));
$('edit-pace').addEventListener('click', () => { $('speed-settings').open = true; setMore(true); sheet.reveal($('speed-settings')); });
$('onboarding-manual').addEventListener('click', () => { setMore(true); $('manual-pace-details').open = true; $('manual-pace-details').scrollIntoView?.({behavior:'smooth',block:'center'}); });
$('manual-pace-form').addEventListener('submit', event => {
  event.preventDefault();
  const kmh = Number($('manual-pace').value);
  if (!Number.isFinite(kmh) || kmh < 1.5 || kmh > 7) { notice('1.5~7.0 km/h 사이로 입력해 주세요.'); return; }
  stopTracking(); state.gpsIssue = ''; leaveOnboarding(); setManualPace(kmh);
});

function estimate(now) {
  const stale = state.tracking && (!state.lastGoodFix || now - state.lastGoodFix > 15000);
  const unreliable = Boolean(state.gpsIssue) || state.tracking && ['inaccurate','jump','too-fast'].includes(tracker.status);
  // Someone choosing a destination is usually standing still or has only just opened the app.
  // Until a real walking speed is measured, the saved (or average) pace answers "how long would it take".
  const walking = state.tracking && tracker.current !== null && tracker.current >= 0.25;
  const speed = state.demo ? state.demoSpeed : walking ? tracker.current : state.baseSpeed;
  const progress = state.route && state.position ? projectOnRoute(state.position,state.route.points,state.route.distance) : null;
  const offRoute = progress && progress.offset > 45;
  const endpointUncertain = state.route?.endpointGap > 20;
  const arrived = progress && progress.remaining < 15 && distance(state.position,state.destination.point) < 25 && !stale && !unreliable && !offRoute && !endpointUncertain;
  const seconds = progress && !stale && !unreliable && !offRoute && !endpointUncertain ? arrived ? 0 : etaSeconds(progress.remaining,speed) : null;
  return {stale,unreliable,speed,progress,offRoute,arrived,seconds,endpointUncertain,walking};
}
let comparisonSignature = '';
function renderComparison() {
  $('route-comparison').classList.toggle('hidden', !state.destination || state.demo);
  $('lamp-button').disabled = !state.routes.length || state.lampBusy || state.routeBusy;
  $('lamp-button').textContent = state.lampBusy ? '등록 가로등 조회 중…' : '등록 가로등 비교하기';
  $('lamp-status').textContent = state.lampMessage;
  $('route-comparison-note').textContent = state.routes.length ? `출발점 기준 / ${(state.baseSpeed * 3.6).toFixed(1)}km/h ${state.speedOrigin === 'calibrated' ? '측정 평균' : '설정 속도'}로 비교해요. 신호/경사는 제외해요. ${state.routes.length === 1 ? '제공기관이 경로 1개만 반환했어요. 다른 길은 만들지 않아요.' : '조회된 후보 중 예상 시간이 짧은 순서예요. 모든 길 중 최단/최속을 보장하지 않아요.'}` : '경로를 찾으면 도보 후보별 거리와 예상 시간을 비교해요.';
  const signature = JSON.stringify([state.routes,state.selectedRoute,state.baseSpeed,state.lampResults,state.routeBusy]);
  if (signature === comparisonSignature) return;
  comparisonSignature = signature; $('route-options').replaceChildren();
  state.routes.forEach((route,index) => {
    const button = document.createElement('button'); button.className = 'route-option'; button.type = 'button'; button.disabled = state.routeBusy;
    button.setAttribute?.('aria-pressed',String(index === state.selectedRoute));
    const title = document.createElement('strong'), detail = document.createElement('span'), lighting = document.createElement('small');
    title.textContent = `${index === 0 ? state.routes.length > 1 ? '빠른 도보 후보' : '도보 경로' : `다른 도보 경로 ${index + 1}`} / ${route.endpointGap > 20 ? '끝점 확인 필요' : `${Math.max(1,Math.ceil(route.distance / state.baseSpeed / 60))}분`}`;
    detail.textContent = `${shortDistance(route.distance)}${index ? ` / 첫 후보보다 약 ${Math.round((route.distance-state.routes[0].distance)/state.baseSpeed/60)}분 더` : ''}${index === state.selectedRoute ? ' / 선택됨' : ' / 눌러서 보기'}`;
    lighting.textContent = state.lampResults ? `경로 20m 이내 등록 가로등 ${state.lampResults[index].length}개 / 실제 밝기 아님` : '가로등 정보 미조회';
    button.append(title,detail,lighting);button.addEventListener('click',()=>{state.selectedRoute=index;state.route=route;draw();fitMap();render();});$('route-options').append(button);
  });
}
$('lamp-button').addEventListener('click',async()=>{
  if (!state.routes.length || state.lampBusy || state.routeBusy || state.demo) return;
  const epoch=state.requestEpoch, routes=state.routes;
  if (!(await askConsent('등록 가로등 정보 비교', '도보 후보 경로를 감싸는 지역의 좌표 범위를 Overpass (overpass-api.de)에 보내 OpenStreetMap의 등록 가로등을 조회해요. 누락될 수 있으며 개수는 실제 밝기/점등/안전성을 뜻하지 않아요.'))) return;
  if(epoch!==state.requestEpoch || routes!==state.routes) return;
  lampController?.abort();lampController=new AbortController();const controller=lampController;
  state.lampBusy=true;state.lampMessage='등록된 가로등을 조회하고 있어요…';render();
  try {
    const results=await getRouteLamps(routes,controller.signal);
    if(controller.signal.aborted || epoch!==state.requestEpoch || routes!==state.routes)return;
    state.lampResults=results;
    state.lampMessage=results.some(r=>r.length) ? '경로 주변의 지도 등록 개수만 비교해요. 반대편 도로의 등불이 포함되거나 누락될 수 있어요. 실제 밝기/점등/안전을 판단할 수 없어 밝은 길로 추천하지 않아요.' : '이 경로 주변에 등록된 가로등을 찾지 못했어요. 가로등이 없거나 어두운 길이라는 뜻은 아니에요. 밝은 길 비교는 자료 부족으로 제공하지 않아요.';
  }catch(error){if(!controller.signal.aborted)state.lampMessage=error.name==='AbortError' ? '가로등 조회 시간이 초과됐어요. 잠시 후 다시 시도해 주세요.' : `가로등 정보를 확인하지 못했어요. ${error.message}`;}
  finally{if(controller===lampController){state.lampBusy=false;render();}}
});

function render() {
  renderCalibration(); renderComparison(); busPilotUI?.render();
  const now = Date.now(), e = estimate(now);
  if (state.gpsIssue && $('gps-recovery').classList.contains('hidden')) { $('gps-recovery').classList.remove('hidden'); raiseSheet(); }
  $('gps-recovery').classList.toggle('hidden', !state.gpsIssue);
  $('gps-problem').textContent = state.gpsIssue;
  $('gps-use-saved').disabled = !state.position;
  $('route-button').disabled = !state.position || !state.destination || state.routeBusy || state.demo;
  $('route-button').textContent = state.routeBusy ? '경로 찾는 중…' : state.route ? '도보 경로 다시 찾기' : '경로와 도착 시간 계산하기';
  $('stops-button').disabled = state.stopBusy;
  $('map-stops').disabled = state.stopBusy;
  $('map-stops').textContent = state.stopBusy ? '조회 중…' : '주변 정류장';
  $('stops-button').textContent = state.stopBusy ? '정류장 찾는 중…' : '주변 700m 정류장 찾기';
  const speedValid = Number.isFinite(e.speed) && !e.stale && !e.unreliable;
  $('walking-speed').textContent = speedValid ? `${(e.speed * 3.6).toFixed(1)} km/h` : '--';
  $('journey-pace-note').textContent = state.demo ? '가상 체험 / 실제 보행 기록이 아니에요' : state.speedOrigin === 'calibrated' ? `내 측정 평균 ${(state.baseSpeed * 3.6).toFixed(1)} km/h / GPS 추정치` : `${state.speedOrigin === 'manual' ? '직접 설정' : '기본'} 속도 ${(state.baseSpeed * 3.6).toFixed(1)} km/h / 실제 측정값이 아니에요`;
  $('speed-source').textContent = state.demo ? '가상 속도' : state.tracking ? e.stale ? '신호 대기' : e.unreliable ? '측정 보류' : e.walking ? 'GPS 측정' : state.speedOrigin === 'calibrated' ? '측정 평균' : state.speedOrigin === 'manual' ? '직접 설정' : '기본 속도' : state.speedOrigin === 'calibrated' ? '측정 평균' : state.speedOrigin === 'manual' ? '직접 설정' : '기본 속도';
  $('tracking-tag').innerHTML = `<i></i>${state.demo ? '가상 체험' : state.routeBusy ? '경로 찾는 중' : !state.destination ? '목적지 선택' : !state.route ? '경로 필요' : state.tracking ? e.stale ? 'GPS 대기' : e.seconds !== null && e.walking ? '실시간 예상' : e.seconds !== null ? '저장 속도 예상' : '속도 확인 중' : '저장 속도 예상'}`;
  $('tracking-tag').classList.toggle('active',state.tracking && !e.stale);
  $('eta-label').textContent = state.demo ? '가상 경로 예상 도착까지' : '예상 도착까지';
  $('remaining-distance').textContent = e.progress ? shortDistance(e.progress.remaining) : '--';
  $('remaining-distance').classList.toggle('empty', !e.progress);
  $('eta-minutes').textContent = e.arrived ? '도착' : e.seconds !== null ? String(Math.max(1,Math.ceil(e.seconds / 60))) : '--';
  // Without an ETA the header shrinks instead of showing a huge placeholder.
  document.body?.classList.toggle('no-eta', !e.arrived && e.seconds === null);
  document.body?.classList.toggle('has-destination', Boolean(state.destination));
  document.body?.classList.toggle('no-pace', state.speedOrigin === 'default');
  $('eta-unit').textContent = e.arrived ? '부근' : '분';
  if (state.route) $('map-tip').textContent = e.seconds !== null ? `${e.arrived ? '도착 부근' : `도보 약 ${Math.max(1,Math.ceil(e.seconds/60))}분`} / 남은 도보 ${shortDistance(e.progress.remaining)}` : e.endpointUncertain ? '보행로 끝점 확인 필요 / 예상 시간 보류' : '위치와 속도 확인 필요 / 예상 시간 보류';
  let note = '실제 도보 경로를 찾기 전에는 도착 시간을 표시하지 않아요.';
  let arrival = '목적지를 정하면 여기에 알려드릴게요';
  if (state.destination && !state.position) arrival = '출발지를 정하거나 위치 측정을 시작해 주세요';
  else if (state.destination && !state.route) { arrival = state.routeBusy ? '도보 경로를 찾고 있어요…' : '경로 계산 버튼을 눌러 주세요'; note = '실제 도보 경로가 없어 거리와 시간을 계산하지 않아요. 지도 점선은 두 지점을 잇는 직선이에요.'; }
  if (state.route) {
    note = state.demo ? '가상 위치, 속도, 경로로 동작을 확인하는 체험이에요. 실제 길 안내가 아니에요.' : `FOSSGIS 도보 경로 / 신호 대기와 경사는 제외${state.route.endpointGap > 0 ? ` / 보행로 끝점과 선택 위치 차이 최대 ${Math.round(state.route.endpointGap)}m. 연결 거리는 시간에 더하지 않아요` : ''}`;
    if (e.endpointUncertain) arrival = '목적지와 보행로 연결을 확인하지 못했어요. 지도에서 가까운 보행로 지점을 선택해 주세요';
    else if (state.gpsIssue) arrival = '위치 확인이 필요해요. 아래에서 재시도 또는 저장 속도 사용을 선택해 주세요';
    else if (e.offRoute) arrival = '경로에서 벗어났어요. 도보 경로를 다시 찾아 주세요';
    else if (e.stale) arrival = '새 GPS 신호를 기다리고 있어요';
    else if (e.unreliable) arrival = '위치 또는 속도가 불확실해 ETA를 보류했어요';
    else if (e.arrived) arrival = '목적지와 가까워요. 실제 입구를 확인해 주세요';
    else if (e.seconds === null) arrival = '도착 시간을 계산하지 못했어요';
    else arrival = `${formatTime(now + e.seconds * 1000)} 도착 예상${e.walking || state.demo ? '' : ' / 설정 속도 기준'}`;
  }
  const navigation = $('walking-navigation');
  navigation.classList.toggle('hidden',!state.route || state.demo);
  let guidance = '내 위치로 걷기를 시작하면 다음 방향을 안내해요.';
  if (state.tracking) {
    if (e.endpointUncertain) guidance = '보행로와 목적지의 연결을 확인한 뒤 경로를 다시 찾아 주세요.';
    else if (document.hidden || e.stale) guidance = 'GPS 갱신 대기 / 화면을 켜고 위치를 확인해 주세요.';
    else if (e.unreliable) guidance = '위치 정확도가 낮아 방향 안내를 보류해요.';
    else if (e.offRoute) guidance = '경로 이탈 / 멈춰서 위치를 확인한 뒤 도보 경로 다시 찾기를 눌러 주세요.';
    else if (e.arrived) guidance = '목적지 부근이에요. 실제 입구를 확인해 주세요.';
    else {
      const next = nextManeuver(state.route,e.progress);
      guidance = next ? `${next.meters < 15 ? '이 부근에서' : `약 ${shortDistance(next.meters)} 후`} ${next.instruction}${next.name ? ` / ${next.name}` : ''}` : '다음 방향 정보가 없어요. 지도와 현장 표지를 확인해 주세요.';
    }
  }
  $('navigation-direction').textContent = guidance;
  $('eta-arrival').textContent = arrival; $('estimate-note').textContent = note;
  const result = $('bus-result'); result.classList.toggle('hidden',!state.busArrival);
  if (state.busArrival) {
    const status = catchStatus(state.busArrival,e.seconds,now), remaining = Math.max(0,Math.ceil((state.busArrival - now) / 60000));
    const headline = status.kind === 'expired' ? '입력한 도착 시간이 지났어요. 새 시간을 확인해 주세요.' : status.kind === 'unknown' ? '도보 ETA가 확인되면 비교할 수 있어요.' : status.kind === 'possible' ? `1분 여유를 포함해 약 ${Math.floor(status.margin / 60)}분 남아요.` : '시간이 빠듯해요. 다음 버스도 확인해 보세요.';
    let copy = result.querySelector('span');
    if (!copy) {
      copy = document.createElement('span'); result.append(copy);
      const clear = document.createElement('button'); clear.textContent = '입력 시간 지우기'; clear.addEventListener('click',() => { state.busArrival = null; render(); }); result.append(clear);
    }
    copy.textContent = `${state.demo ? '[가상 보행 체험] ' : ''}[직접 입력 / 실시간 아님] ${remaining}분 후 도착. ${headline} 목적지가 탑승 정류장인지 확인해 주세요.`;
    result.classList.toggle('warn',status.kind !== 'possible');
  }
  meetingUI?.refresh();
  // The summary and the panel change height with their text.
  sheet.layout(true);
}

const DEMO_POINTS = [[37.5665,126.9780],[37.5665,126.9792],[37.5672,126.9792],[37.5684,126.9794],[37.5685,126.9810],[37.5692,126.9812],[37.5700,126.9814],[37.5703,126.9827]];
function pointAlong(points, meters) {
  for (let i = 1; i < points.length; i++) {
    const length = distance(points[i - 1],points[i]);
    if (meters <= length) { const t = length ? meters / length : 0; return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t,points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t]; }
    meters -= length;
  }
  return points.at(-1);
}
function startDemo() {
  leaveOnboarding();
  clearRequests(); stopTracking(); tracker.reset(); state.demo = true; state.demoProgress = 0; state.busArrival = null;
  state.position = DEMO_POINTS[0]; state.start = state.position;
  state.destination = {point:DEMO_POINTS.at(-1),name:'가상 목적지 / 도보 체험',source:'가상 데이터'};
  state.route = {points:DEMO_POINTS,distance:pathDistance(DEMO_POINTS),source:'가상 체험'};
  $('destination-name').textContent = state.destination.name; $('destination-detail').textContent = '가상 위치와 경로 / 실제 길 안내가 아니에요';
  $('clear-destination').classList.remove('hidden'); $('map-gate').classList.add('hidden');
  $('set-start').classList.add('hidden');
  $('map-caption').textContent = state.mapEnabled ? '지도 위 가상 경로 / 실제 보행로가 아니에요' : '온라인 지도 꺼짐 / 가상 경로만 표시 중';
  $('map-tip').textContent = '가상 이동에 따라 남은 시간과 거리가 바뀌어요';
  stopLayer.clearLayers(); $('stop-results').classList.add('hidden'); notice(); draw(); fitMap(); render();
}
function exitDemo() {
  revealTarget = null;
  state.demo = false; state.position = null; state.start = null; state.route = null; state.destination = null; state.busArrival = null;
  $('destination-name').textContent = '지도에서 목적지를 선택해 주세요';
  $('set-start').classList.remove('hidden');
  $('destination-detail').textContent = '장소 검색이나 좌표 입력도 가능해요'; $('clear-destination').classList.add('hidden');
  $('map-tip').textContent = '지도를 눌러 목적지를 정하세요';
  if (!state.mapEnabled) $('map-gate').classList.remove('hidden');
  $('map-caption').textContent = state.mapEnabled ? '초기 지도: 대구대 / 현재 위치가 아니에요' : '온라인 지도 꺼짐';
  draw(); render();
}

setInterval(() => {
  const now = Date.now(), delta = Math.min(2,(now - lastTick) / 1000); lastTick = now;
  checkGpsWait(now);
  if (state.demo && document.visibilityState === 'visible') {
    state.demoSpeed = 1.2 + .16 * Math.sin(now / 20000);
    state.demoProgress = Math.min(state.route.distance,state.demoProgress + delta * state.demoSpeed);
    state.position = pointAlong(DEMO_POINTS,state.demoProgress); draw();
  }
  render();
},1000);
const savedPace = readPace();
if (savedPace) {
  state.baseSpeed = savedPace.speed; state.speedOrigin = savedPace.origin === 'manual' ? 'manual' : 'calibrated';
  $('base-speed').value = (state.baseSpeed * 3.6).toFixed(1);
  $('base-speed-value').textContent = `${(state.baseSpeed * 3.6).toFixed(1)} km/h`;
}
// Everyone starts on the map. Without a saved pace the map offers the measurement instead of forcing it.
leaveOnboarding(); enableMap();
render();

// With a sharing server configured for this deployment, friends never see or type its address.
if (SHARING_SERVER_ORIGIN) { $('sharing-server').value = SHARING_SERVER_ORIGIN; $('sharing-server-settings').classList.add('hidden'); }
// Without one, the screen says so plainly instead of leaving people to wonder why nothing happens.
$('friends-unavailable').classList.toggle('hidden', Boolean(SHARING_SERVER_ORIGIN));
document.body?.classList.toggle('no-sharing-server', !SHARING_SERVER_ORIGIN);
meetingUI = initMeetupUI({map,L:mapAPI,askConsent,notice,formatTime,
  getContext:() => ({...state,estimate:estimate(Date.now()),fix:tracker.lastFix}),
  requestGps:startTracking,
  showSharedMap:() => { $('map-gate').classList.add('hidden'); if (!state.mapEnabled) $('map-caption').textContent = '온라인 지도 꺼짐 / 동의한 친구의 좌표만 표시해요'; },
  selectDestination:(point,name) => { if (state.demo) exitDemo(); setDestination(point,name,'친구와의 약속 장소'); fitMap(); }
});

// Signing in is also the agreement to connect the map: the button says so. First-time users
// continue to the pace measurement with their location shown, returning users to the map.
loginGate = initLoginGate({session:accountSession,
  onSignedIn:() => { const action = afterLogin; afterLogin = null; action?.(); render(); },
  onSignedOut:() => { if (state.tracking) stopTracking(); meetingUI?.pauseSharing('로그아웃해서 위치 공유를 중지했어요.'); setMore(false); render(); }
});

initFriendsUI({session:accountSession,requireLogin:action => requireLogin(action,'friends')});

// An opened invitation belongs to the meeting view.
if (window.location?.hash?.includes('meeting=1')) showView('meet');

for (const id of ['fit-friends','set-start','set-destination']) $(id).addEventListener('click', () => { setMore(false); setSheet(false); });
busPilotUI = initBusPilot({session:accountSession,
  getContext:()=>({...state,estimate:estimate(Date.now())}),
  showStop:async stop=>{
    if(state.demo){notice('체험을 종료한 뒤 실제 정류장을 확인해 주세요.');return;}
    if(!state.mapEnabled){
      if(!(await askConsent('정류장 지도 보기', `${mapProvider} 지도 서버에 정류장이 있는 지역과 IP를 보내요. 현재 GPS 위치는 보내지 않아요.`)))return;
      enableMap();
    }
    setMore(false); setSheet(false);
    pilotLayer.clearLayers();
    marker(stop.point,'stop selected',`${stop.name} / 894번 실제 도착정보`).on('click',()=>{
      showView('bus');
    }).addTo(pilotLayer);
    map.setView(stop.point,17);$('map').scrollIntoView?.({behavior:'smooth',block:'start'});
    $('map-caption').textContent='대구대(정문1) / 공식 정류소 05633 / 현재 위치가 아니에요';
  },
  selectStop:stop=>{setDestination([...stop.point],stop.name,'TAGO 공식 정류장');fitMap();}
});

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js').catch(() => {});

