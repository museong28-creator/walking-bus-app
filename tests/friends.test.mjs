import test from 'node:test';
import assert from 'node:assert/strict';
import {createFriends, NICKNAME_PATTERN, nicknameKey, friendMessage} from '../src/friends.js';
import {initFriendsUI} from '../src/friends-ui.js';

// An in-memory database that behaves like the published rules: documents can be created but
// never overwritten, and a batch is written completely or not at all.
function database() {
  const docs = new Map();let offline = false, beforeCreate = null;
  const store = {
    now: () => 'server-time',
    async get(path) { if (offline) throw new Error('offline'); return docs.has(path) ? structuredClone(docs.get(path)) : null; },
    async create(documents) {
      if (offline) throw new Error('offline');
      if (beforeCreate) { const hook = beforeCreate; beforeCreate = null; hook(docs); }
      if (documents.some(([path]) => docs.has(path))) throw Object.assign(new Error('denied'), {code: 'permission-denied'});
      for (const [path, data] of documents) docs.set(path, structuredClone(data));
    },
    async list(path) { if (offline) throw new Error('offline'); return [...docs].filter(([key]) => key.startsWith(path + '/')).map(([key, data]) => ({id: key.slice(path.length + 1), data})); },
    async remove(path) { if (offline) throw new Error('offline'); docs.delete(path); },
  };
  return {docs, store, setOffline(value) { offline = value; }, race(hook) { beforeCreate = hook; }};
}
const account = (db, uid) => { const session = {user: uid ? {uid} : null, app: {}}; return {session, friends: createFriends({session, loadStore: async () => db.store})}; };

test('nicknames are 2 to 12 Korean, Latin, digit or underscore characters and compare case-insensitively', () => {
  for (const good of ['걷는사람', 'walker_01', '무성', 'AB']) assert.equal(NICKNAME_PATTERN.test(good), true, good);
  for (const bad of ['a', '', '이름이열세글자를넘어가요네', 'has space', 'semi;colon', 'path/part', '<b>']) assert.equal(NICKNAME_PATTERN.test(bad), false, bad);
  assert.equal(nicknameKey(' Walker '), 'walker');
});

test('a nickname can be claimed once and the same name in another case is refused for someone else', async () => {
  const db = database(), a = account(db, 'uid-a'), b = account(db, 'uid-b');
  assert.equal(await a.friends.profile(), null);
  assert.deepEqual(await a.friends.claimNickname(' Walker '), {nickname: 'Walker'});
  assert.deepEqual(await a.friends.profile(), {nickname: 'Walker'});
  assert.deepEqual(db.docs.get('nicknames/walker'), {uid: 'uid-a', nickname: 'Walker', createdAt: 'server-time'});
  await assert.rejects(b.friends.claimNickname('walker'), {code: 'TAKEN'});
  await assert.rejects(b.friends.claimNickname('WALKER'), {code: 'TAKEN'});
  assert.equal(await b.friends.profile(), null);
  // One nickname per account.
  await assert.rejects(a.friends.claimNickname('Another'), {code: 'HAS_NICKNAME'});
  await assert.rejects(b.friends.claimNickname('x'), {code: 'INVALID'});
});

test('two people choosing the same free name at the same moment: only the first write wins', async () => {
  const db = database(), b = account(db, 'uid-b');
  // uid-a's write lands between uid-b's check and uid-b's write.
  db.race(docs => { docs.set('nicknames/same', {uid: 'uid-a', nickname: 'Same'}); docs.set('profiles/uid-a', {nickname: 'Same'}); });
  await assert.rejects(b.friends.claimNickname('same'), {code: 'TAKEN'});
  assert.equal(db.docs.has('profiles/uid-b'), false);
  assert.equal(db.docs.get('nicknames/same').uid, 'uid-a');
});

test('friends are added by ID into my own list only, without duplicates, self-adds or unknown IDs', async () => {
  const db = database(), a = account(db, 'uid-a'), b = account(db, 'uid-b'), c = account(db, 'uid-c');
  await assert.rejects(a.friends.addFriend('Bee'), {code: 'NEED_NICKNAME'});
  await a.friends.claimNickname('Ant'); await b.friends.claimNickname('Bee'); await c.friends.claimNickname('가람');
  assert.deepEqual(await a.friends.addFriend('bee'), {uid: 'uid-b', nickname: 'Bee'});
  await a.friends.addFriend('가람');
  assert.deepEqual((await a.friends.listFriends()).sort((x, y) => x.uid.localeCompare(y.uid)), [{uid: 'uid-b', nickname: 'Bee'}, {uid: 'uid-c', nickname: '가람'}]);
  // Adding is one-directional: nothing appears in the other person's list.
  assert.deepEqual(await b.friends.listFriends(), []);
  await assert.rejects(a.friends.addFriend('Bee'), {code: 'ALREADY'});
  await assert.rejects(a.friends.addFriend('ant'), {code: 'SELF'});
  await assert.rejects(a.friends.addFriend('nobody'), {code: 'NOT_FOUND'});
  await assert.rejects(a.friends.addFriend('../etc'), {code: 'NOT_FOUND'});
  await a.friends.removeFriend('uid-b');
  assert.deepEqual(await a.friends.listFriends(), [{uid: 'uid-c', nickname: '가람'}]);
});

test('signed-out use and database failures give our own errors, never raw ones', async () => {
  const db = database(), nobody = account(db, null), a = account(db, 'uid-a');
  await assert.rejects(nobody.friends.profile(), {code: 'AUTH_REQUIRED'});
  await assert.rejects(nobody.friends.claimNickname('Walker'), {code: 'AUTH_REQUIRED'});
  db.setOffline(true);
  await assert.rejects(a.friends.profile(), {code: 'UNAVAILABLE'});
  await assert.rejects(a.friends.claimNickname('Walker'), {code: 'UNAVAILABLE'});
  assert.match(friendMessage({code: 'TAKEN'}), /이미/);
  assert.doesNotMatch(friendMessage(new Error('secret-detail')), /secret/);
});

// ---------- the card and the nickname dialog ----------
function page() {
  const elements = new Map();
  const make = () => { const classes = new Set(), listeners = {};
    return {textContent: '', value: '', disabled: false, open: false, children: [], listeners,
      classList: {toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, contains: name => classes.has(name)},
      addEventListener(type, fn) { listeners[type] = fn; }, setAttribute() {}, append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      showModal() { this.open = true; }, close() { this.open = false; }}; };
  const $ = id => { if (!elements.has(id)) elements.set(id, make()); return elements.get(id); };
  return {$, document: {getElementById: $, createElement: make}};
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function ui(db, uid) {
  const p = page(), listeners = new Set(), session = {user: uid ? {uid} : null, app: {}, subscribe(fn) { listeners.add(fn); fn(session.user); }};
  const logins = [], copied = [];
  initFriendsUI({document: p.document, session, friends: createFriends({session, loadStore: async () => db.store}), requireLogin: action => logins.push(action), clipboard: {writeText: async text => { copied.push(text); }}});
  const hidden = id => p.$(id).classList.contains('hidden');
  return {...p, hidden, logins, copied, signIn(next) { session.user = {uid: next}; for (const fn of listeners) fn(session.user); },
    async submit(form, input, value) { p.$(input).value = value; await p.$(form).listeners.submit({preventDefault() {}}); await settle(); }};
}

test('signed out, the card only offers to log in', async () => {
  const h = ui(database(), null); await settle();
  assert.equal(h.hidden('friends-login'), false); assert.equal(h.hidden('friend-add-form'), true); assert.equal(h.hidden('nickname-open'), true);
  h.$('friends-login').listeners.click(); assert.equal(h.logins.length, 1);
});

test('the first login asks for a nickname once; a taken name is explained and a free one becomes my ID', async () => {
  const db = database(); await account(db, 'uid-b').friends.claimNickname('Bee');
  const h = ui(db, 'uid-a'); await settle();
  assert.equal(h.$('nickname-dialog').open, true); assert.equal(h.hidden('friend-add-form'), true);
  await h.submit('nickname-form', 'nickname-input', 'x');
  assert.match(h.$('nickname-status').textContent, /2~12자/); assert.equal(db.docs.has('profiles/uid-a'), false);
  await h.submit('nickname-form', 'nickname-input', 'bee');
  assert.match(h.$('nickname-status').textContent, /이미 다른 사람/); assert.equal(h.$('nickname-dialog').open, true);
  await h.submit('nickname-form', 'nickname-input', 'Ant');
  assert.equal(h.$('nickname-dialog').open, false); assert.equal(h.$('my-nickname').textContent, 'Ant');
  assert.equal(h.hidden('friend-add-form'), false); assert.equal(h.hidden('my-id-line'), false);
  await h.$('copy-nickname').listeners.click(); assert.deepEqual(h.copied, ['Ant']);
});

test('choosing "later" leaves the app usable and the nickname button available', async () => {
  const h = ui(database(), 'uid-a'); await settle();
  h.$('nickname-later').listeners.click();
  assert.equal(h.$('nickname-dialog').open, false); assert.equal(h.hidden('nickname-open'), false);
});

test('adding by ID lists the friend, reports unknown IDs, and a friend can be removed', async () => {
  const db = database(); await account(db, 'uid-a').friends.claimNickname('Ant'); await account(db, 'uid-b').friends.claimNickname('Bee');
  const h = ui(db, 'uid-a'); await settle();
  assert.equal(h.$('nickname-dialog').open, false); assert.equal(h.hidden('friend-id-empty'), false);
  await h.submit('friend-add-form', 'friend-id-input', 'nobody');
  assert.match(h.$('friend-add-status').textContent, /찾지 못했어요/); assert.equal(h.$('friend-id-list').children.length, 0);
  await h.submit('friend-add-form', 'friend-id-input', 'Bee');
  assert.match(h.$('friend-add-status').textContent, /Bee 님을 친구로 추가/); assert.equal(h.$('friend-id-input').value, '');
  const rows = h.$('friend-id-list').children; assert.equal(rows.length, 1);
  // The name is inserted as text, never as markup.
  assert.equal(rows[0].children[0].textContent, 'Bee'); assert.equal(h.hidden('friend-id-empty'), true);
  await rows[0].children[1].listeners.click(); await settle();
  assert.equal(h.$('friend-id-list').children.length, 0); assert.equal(db.docs.has('profiles/uid-a/friends/uid-b'), false);
});

test('a database that cannot be reached is explained instead of showing an empty friend list', async () => {
  const db = database(); db.setOffline(true);
  const h = ui(db, 'uid-a'); await settle();
  assert.match(h.$('friend-add-status').textContent, /불러오지 못했어요/); assert.equal(h.$('nickname-dialog').open, false);
});
