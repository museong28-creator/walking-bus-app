// Nicknames and the friend list, stored in Firestore under the signed-in Google account.
//
//   nicknames/{lower-case nickname} -> {uid, nickname, createdAt}   one document per name: the uniqueness lock
//   profiles/{uid}                  -> {nickname, createdAt}
//   profiles/{uid}/friends/{uid}    -> {nickname, addedAt}          my own list; adding is one-directional
//
// server/firestore.rules enforces all of it: a nickname document can only be created, never
// overwritten, so two people can never hold the same name even if they tap at the same moment.

export const NICKNAME_PATTERN = /^[가-힣A-Za-z0-9_]{2,12}$/;
export const nicknameKey = nickname => String(nickname).trim().toLowerCase();

export class FriendsError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new FriendsError(code); };

export const FRIEND_MESSAGES = Object.freeze({
  AUTH_REQUIRED: '로그인이 필요해요.',
  INVALID: '닉네임은 한글, 영문, 숫자, 밑줄(_)로 2~12자까지 쓸 수 있어요.',
  TAKEN: '이미 다른 사람이 쓰는 닉네임이에요. 다른 이름을 정해 주세요.',
  HAS_NICKNAME: '이미 닉네임을 정했어요.',
  NEED_NICKNAME: '먼저 내 닉네임을 정해 주세요.',
  NOT_FOUND: '그 아이디를 쓰는 사람을 찾지 못했어요. 철자를 확인해 주세요.',
  SELF: '내 아이디는 추가할 수 없어요.',
  ALREADY: '이미 친구 목록에 있어요.',
  UNAVAILABLE: '친구 정보를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.',
});
export const friendMessage = error => FRIEND_MESSAGES[error?.code] || FRIEND_MESSAGES.UNAVAILABLE;

// Loaded only when a signed-in user opens a feature that needs it.
async function loadFirestore(app) {
  const sdk = await import('https://www.gstatic.com/firebasejs/13.3.0/firebase-firestore.js');
  const db = sdk.getFirestore(app);
  const ref = path => sdk.doc(db, ...path.split('/'));
  return {
    now: () => sdk.serverTimestamp(),
    async get(path) { const snapshot = await sdk.getDoc(ref(path)); return snapshot.exists() ? snapshot.data() : null; },
    // All documents are written together or not at all.
    async create(documents) { const batch = sdk.writeBatch(db); for (const [path, data] of documents) batch.set(ref(path), data); await batch.commit(); },
    async list(path) { const result = await sdk.getDocs(sdk.collection(db, ...path.split('/'))); return result.docs.map(item => ({id: item.id, data: item.data()})); },
    async remove(path) { await sdk.deleteDoc(ref(path)); },
  };
}

export function createFriends({session, loadStore = loadFirestore} = {}) {
  let store = null, storeFor = null;
  const uid = () => session.user?.uid || fail('AUTH_REQUIRED');
  async function open() {
    uid();
    if (!store || storeFor !== session.app) { storeFor = session.app; store = await loadStore(session.app); }
    return store;
  }
  // Anything that is not one of our own answers (offline, rules not published, quota) is "unavailable".
  const guarded = action => async (...args) => {
    try { return await action(...args); }
    catch (error) { if (error instanceof FriendsError) throw error; fail('UNAVAILABLE'); }
  };

  const profile = guarded(async () => {
    const db = await open(), data = await db.get(`profiles/${uid()}`);
    return data ? {nickname: data.nickname} : null;
  });

  const claimNickname = guarded(async value => {
    const nickname = String(value ?? '').trim();
    if (!NICKNAME_PATTERN.test(nickname)) fail('INVALID');
    const db = await open(), me = uid(), key = nicknameKey(nickname);
    if (await db.get(`profiles/${me}`)) fail('HAS_NICKNAME');
    if (await db.get(`nicknames/${key}`)) fail('TAKEN');
    try {
      await db.create([[`nicknames/${key}`, {uid: me, nickname, createdAt: db.now()}], [`profiles/${me}`, {nickname, createdAt: db.now()}]]);
    } catch (error) {
      // Someone took the name between the check and the write: the rules refused to overwrite it.
      const holder = await db.get(`nicknames/${key}`).catch(() => null);
      if (holder && holder.uid !== me) fail('TAKEN');
      throw error;
    }
    return {nickname};
  });

  const addFriend = guarded(async value => {
    const wanted = String(value ?? '').trim();
    if (!NICKNAME_PATTERN.test(wanted)) fail('NOT_FOUND');
    const db = await open(), me = uid();
    if (!(await db.get(`profiles/${me}`))) fail('NEED_NICKNAME');
    const holder = await db.get(`nicknames/${nicknameKey(wanted)}`);
    if (!holder) fail('NOT_FOUND');
    if (holder.uid === me) fail('SELF');
    if (await db.get(`profiles/${me}/friends/${holder.uid}`)) fail('ALREADY');
    await db.create([[`profiles/${me}/friends/${holder.uid}`, {nickname: holder.nickname, addedAt: db.now()}]]);
    return {uid: holder.uid, nickname: holder.nickname};
  });

  const listFriends = guarded(async () => {
    const db = await open();
    return (await db.list(`profiles/${uid()}/friends`)).map(item => ({uid: item.id, nickname: String(item.data.nickname || '')}))
      .sort((a, b) => a.nickname.localeCompare(b.nickname, 'ko'));
  });

  const removeFriend = guarded(async friendUid => { const db = await open(); await db.remove(`profiles/${uid()}/friends/${friendUid}`); });

  return {profile, claimNickname, addFriend, listFriends, removeFriend};
}
