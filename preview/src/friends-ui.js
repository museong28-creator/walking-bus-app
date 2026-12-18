import {createFriends, friendMessage, NICKNAME_PATTERN, FRIEND_MESSAGES} from './friends.js';

// The "my ID / add a friend by ID" card and the nickname dialog.
// requireLogin(action): the app's own login step; it runs action once the user is signed in.
export function initFriendsUI({document: doc = document, session, friends = createFriends({session}), requireLogin, clipboard = globalThis.navigator?.clipboard} = {}) {
  const $ = id => doc.getElementById(id);
  let me = null, list = [], loaded = false, busy = false, asked = false, epoch = 0;

  function render() {
    const signedIn = Boolean(session.user);
    $('friends-login').classList.toggle('hidden', signedIn);
    $('nickname-open').classList.toggle('hidden', !signedIn || !loaded || Boolean(me));
    $('my-id-line').classList.toggle('hidden', !me);
    $('my-nickname').textContent = me?.nickname || '';
    $('friend-add-form').classList.toggle('hidden', !me);
    for (const id of ['friend-id-input', 'friend-add-button', 'nickname-input', 'nickname-submit']) $(id).disabled = busy;
    const rows = list.map(friend => {
      const item = doc.createElement('li'), name = doc.createElement('strong'), remove = doc.createElement('button');
      name.textContent = friend.nickname;
      remove.type = 'button'; remove.className = 'link-button'; remove.textContent = '삭제';
      remove.setAttribute?.('aria-label', `${friend.nickname} 친구 삭제`);
      remove.addEventListener('click', () => removeFriend(friend));
      item.append(name, remove); return item;
    });
    $('friend-id-list').replaceChildren(...rows);
    $('friend-id-empty').classList.toggle('hidden', !me || list.length > 0);
  }
  const run = async action => {
    if (busy) return; busy = true; render();
    try { await action(); } finally { busy = false; render(); }
  };

  // Loads my nickname and friends. On the first login without a nickname, asks for one once.
  async function load() {
    const current = ++epoch;
    me = null; list = []; loaded = false; render();
    if (!session.user) return;
    try {
      const profile = await friends.profile();
      const items = profile ? await friends.listFriends() : [];
      if (current !== epoch) return;
      me = profile; list = items; loaded = true; $('friend-add-status').textContent = '';
      if (!me && !asked) { asked = true; openNickname(); }
    } catch (error) { if (current === epoch) $('friend-add-status').textContent = friendMessage(error); }
    render();
  }

  function openNickname() {
    $('nickname-status').textContent = '한글, 영문, 숫자, 밑줄(_) 2~12자. 친구가 이 이름으로 나를 찾아요. 정한 뒤에는 바꿀 수 없어요.';
    if (!$('nickname-dialog').open) $('nickname-dialog').showModal();
  }
  $('nickname-open').addEventListener('click', openNickname);
  $('nickname-later').addEventListener('click', () => $('nickname-dialog').close());
  $('friends-login').addEventListener('click', () => requireLogin(() => {}));
  $('nickname-form').addEventListener('submit', event => {
    event?.preventDefault?.();
    const nickname = $('nickname-input').value.trim();
    if (!NICKNAME_PATTERN.test(nickname)) { $('nickname-status').textContent = FRIEND_MESSAGES.INVALID; return; }
    return run(async () => {
      $('nickname-status').textContent = '사용할 수 있는 이름인지 확인하고 있어요…';
      try { me = await friends.claimNickname(nickname); loaded = true; $('nickname-dialog').close(); $('friend-add-status').textContent = `내 아이디를 "${me.nickname}"(으)로 정했어요.`; }
      catch (error) {
        $('nickname-status').textContent = friendMessage(error);
        // Another tab or device already set it: show that name instead of asking again.
        if (error?.code === 'HAS_NICKNAME') { $('nickname-dialog').close(); await load(); }
      }
    });
  });
  $('friend-add-form').addEventListener('submit', event => {
    event?.preventDefault?.();
    const wanted = $('friend-id-input').value.trim();
    if (!wanted) return;
    return run(async () => {
      try {
        const friend = await friends.addFriend(wanted);
        list = [...list, friend].sort((a, b) => a.nickname.localeCompare(b.nickname, 'ko'));
        $('friend-id-input').value = ''; $('friend-add-status').textContent = `${friend.nickname} 님을 친구로 추가했어요.`;
      } catch (error) { $('friend-add-status').textContent = friendMessage(error); }
    });
  });
  function removeFriend(friend) {
    return run(async () => {
      try { await friends.removeFriend(friend.uid); list = list.filter(item => item.uid !== friend.uid); $('friend-add-status').textContent = `${friend.nickname} 님을 목록에서 지웠어요.`; }
      catch (error) { $('friend-add-status').textContent = friendMessage(error); }
    });
  }
  $('copy-nickname').addEventListener('click', async () => {
    if (!me) return;
    try { await clipboard.writeText(me.nickname); $('friend-add-status').textContent = '내 아이디를 복사했어요. 친구에게 알려 주세요.'; }
    catch { $('friend-add-status').textContent = `내 아이디는 "${me.nickname}"이에요.`; }
  });

  // subscribe() reports the current state at once and again on every sign-in or sign-out.
  session.subscribe(() => { void load(); });
  return {reload: load};
}
