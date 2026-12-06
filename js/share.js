'use strict';
/* ===================== Общая тетрадь: синхронизация с сервером ===================== */
// Общие данные. «Готовлю сейчас», таймеры и настройки остаются у каждого свои.
const SHARE_STORES = ['recipes', 'finds', 'notes', 'menu', 'places', 'holidays', 'prices', 'shopstate'];
const SHARE_KEYPATH = { menu: 'date', prices: 'key', shopstate: 'key' };
const STORE_WORDS = {
  recipes: ['рецепт', 'рецепты'], finds: ['находку', 'находки'], notes: ['заметку', 'заметки'],
  menu: ['', 'меню'], places: ['место', 'места'], holidays: ['праздник', 'праздники']
};

// «kulinar.….sslip.io#ключ» или «https://…#ключ» → {url, key}
function parseInvite(code) {
  const s = String(code || '').trim().replace(/\s+/g, '');
  const i = s.indexOf('#');
  if (i < 1) return null;
  let host = s.slice(0, i).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const key = s.slice(i + 1);
  if (!host || key.length < 16) return null;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);   // для проверки на компьютере
  return { url: (local ? 'http://' : 'https://') + host, key };
}

const Share = {
  busy: false,
  again: false,
  timer: null,

  cfg: () => DB.getMeta('share', null),
  saveCfg: (c) => DB.setMeta('share', c),

  async req(c, path, opt = {}) {
    let r;
    try {
      r = await fetch(c.url + path, { ...opt, cache: 'no-store', headers: { Authorization: 'Bearer ' + c.key, ...(opt.headers || {}) } });
    } catch (e) {
      throw new Error('Нет связи с сервером');
    }
    if (r.status === 401) throw new Error('Сервер не принял код — возможно, участника отключили');
    if (r.status === 429) throw new Error('Слишком много попыток, подожди 15 минут');
    if (!r.ok) throw new Error('Сервер ответил ошибкой ' + r.status);
    return r;
  },

  ping: (c) => Share.req(c, '/api/ping').then((r) => r.json()),

  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run('auto'), 3000);
  },

  // собрать то, что изменилось здесь после прошлой отправки
  async localChanges(since) {
    const out = [];
    for (const s of SHARE_STORES) {
      const kp = SHARE_KEYPATH[s] || 'id';
      for (const v of await DB.all(s)) if ((v._u || 0) > since) out.push({ store: s, k: String(v[kp]), u: v._u, data: v });
    }
    for (const t of await DB.all('tombs')) {
      if ((t._u || 0) > since && (SHARE_STORES.includes(t.store) || t.store === 'photos')) out.push({ store: t.store, k: String(t.k), u: t._u, deleted: true });
    }
    return out;
  },

  // применить пришедшее с сервера
  async apply(list) {
    let n = 0;
    for (const ch of list) {
      if (ch.store === 'photos') {
        if (ch.deleted && await DB.get('photos', ch.k)) {
          await DB.rawDel('photos', ch.k);
          const u = Photos.cache.get(ch.k);
          if (u) { URL.revokeObjectURL(u); Photos.cache.delete(ch.k); }
          n++;
        }
        continue;
      }
      if (!SHARE_STORES.includes(ch.store)) continue;
      const local = await DB.get(ch.store, ch.k);
      if (local && (local._u || 0) >= ch.u) continue;
      const tomb = await DB.get('tombs', ch.store + '|' + ch.k);
      if (!local && tomb && tomb._u >= ch.u) continue;
      if (ch.deleted) {
        if (local) { await DB.rawDel(ch.store, ch.k); n++; }
      } else {
        await DB.rawPut(ch.store, { ...ch.data, _u: ch.u });
        n++;
      }
    }
    return n;
  },

  async run(mode = 'auto') {
    const c = await this.cfg();
    if (!c || !c.url) return false;
    if (this.busy) { this.again = true; return false; }
    if (!navigator.onLine) { if (mode === 'manual') toast('Нет интернета — обновлю, когда появится'); return false; }
    this.busy = true;
    this.mark(true);
    const started = Date.now();
    try {
      const changes = await this.localChanges(c.lastPush || 0);
      const photos = await DB.keys('photos');
      const res = await (await this.req(c, '/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor: c.cursor || 0, changes, photos })
      })).json();

      let applied = await this.apply(res.changes || []);
      for (const id of res.upload || []) {
        const p = await DB.get('photos', id);
        if (p && p.blob) await this.req(c, '/api/photo/' + encodeURIComponent(id), { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: p.blob });
      }
      for (const id of res.download || []) {
        try {
          const r = await this.req(c, '/api/photo/' + encodeURIComponent(id));
          await DB.rawPut('photos', { id, blob: await r.blob(), _u: Date.now() });
          applied++;
        } catch (e) { /* фото догрузится в следующий раз */ }
      }

      const fresh = (await this.cfg()) || c;
      Object.assign(fresh, { cursor: res.cursor, lastPush: started, last: Date.now(), error: '' });
      await this.saveCfg(fresh);
      if (applied) this.refresh();
      if (mode === 'manual') toast(applied ? `Готово — обновлено: ${applied}` : 'Всё уже свежее');
      return true;
    } catch (e) {
      const fresh = (await this.cfg()) || c;
      fresh.error = e.message;
      await this.saveCfg(fresh);
      if (mode !== 'auto') toast(e.message);
      return false;
    } finally {
      this.busy = false;
      this.mark(false);
      if (location.hash.startsWith('#/settings') && mode === 'auto') this.refresh();
      if (this.again) { this.again = false; this.touch(); }
    }
  },

  // перерисовать экран, но не трогать формы, листы и «Готовлю», чтобы не потерять ввод
  refresh() {
    if (/\/(edit|new|cook)$/.test(location.hash) || document.querySelector('#sheet-root.open')) return;
    rerender();
  },

  mark(on) {
    const t = document.querySelector('#tabbar [data-tab="settings"]');
    if (t) t.classList.toggle('syncing', on);
  },

  // how: 'merge' — отправить своё и взять общее; 'pull' — заменить данные этого телефона общими
  async connect(inv, how) {
    const info = await this.ping(inv);
    const c = { url: inv.url, key: inv.key, name: info.name, cursor: 0, lastPush: 0, last: 0, error: '' };
    if (how === 'pull') {
      for (const s of [...SHARE_STORES, 'photos', 'tombs']) await DB.rawClear(s);
      Photos.resetCache();
      c.lastPush = Date.now();
    } else {
      // не отправляем копии того, что в общей тетради уже есть под тем же названием
      // (например, стартовые рецепты, которые приложение добавило само)
      const res = await (await this.req(c, '/api/sync', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor: 0, changes: [], photos: [] })
      })).json();
      const titles = {};
      for (const ch of res.changes || []) {
        if (ch.deleted || !ch.data || SHARE_KEYPATH[ch.store] || ch.store === 'photos') continue;
        (titles[ch.store] = titles[ch.store] || new Map()).set(String(ch.data.title || ch.data.name || '').trim().toLowerCase(), ch.k);
      }
      for (const [store, map] of Object.entries(titles)) {
        for (const v of await DB.all(store)) {
          const t = String(v.title || v.name || '').trim().toLowerCase();
          if (t && map.has(t) && map.get(t) !== v.id) await DB.rawDel(store, v.id);
        }
      }
    }
    await this.saveCfg(c);
    DB.me = c.name;
    return this.run('connect');
  },

  async disconnect() {
    await DB.setMeta('share', null);
    DB.me = '';
  },

  async init() {
    const c = await this.cfg();
    DB.me = (c && c.name) || '';
    DB.onChange = (store) => { if (SHARE_STORES.includes(store) || store === 'photos') this.touch(); };
    this.run('auto');
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.run('auto'); });
    window.addEventListener('online', () => this.run('auto'));
    setInterval(() => { if (!document.hidden) this.run('auto'); }, 60000);
  }
};

/* ---------- Карточка в «Ещё» ---------- */
async function shareCardHTML() {
  const c = await Share.cfg();
  if (!c || !c.url) {
    return `<section class="card" id="shareCard">
      <h2 class="card-title">Общая тетрадь</h2>
      <p class="muted">Рецепты, меню, праздники и список покупок — общие с близкими. Каждый может добавлять и править, а в журнале видно, кто что изменил.</p>
      <label class="field slim"><span>Код приглашения</span><textarea id="shareCode" rows="2" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" placeholder="kulinar.…sslip.io#…"></textarea></label>
      <button class="btn wide" data-share="connect">Подключиться</button>
      <p class="hint">Код выдаёт сервер командой <b>kulinar add Имя</b> — у каждого участника свой.</p>
    </section>`;
  }
  return `<section class="card" id="shareCard">
    <h2 class="card-title">Общая тетрадь</h2>
    <p class="sync-state ${c.error ? 'bad' : 'ok'}"><i></i>${c.error ? esc(c.error) : `Ты в общей тетради как ${esc(c.name || '…')}`}</p>
    <p class="muted small">${c.last ? `Обновлено: ${esc(fmtDateTime(c.last))}` : 'Ещё не обновлялось'}${c.members && c.members.length ? ` · участники: ${esc(c.members.join(', '))}` : ''}</p>
    <button class="btn wide" data-share="log">${Icons.clock || ''} Журнал изменений</button>
    <button class="btn ghost wide" data-share="now">${Icons.refresh} Обновить сейчас</button>
    <button class="btn ghost wide" data-share="off">Выйти из общей тетради</button>
    <p class="hint">Общее: рецепты, находки, места, заметки, меню, праздники, цены и список покупок. «Готовлю сейчас» и таймеры — у каждого свои.</p>
  </section>`;
}

function bindShareCard(root) {
  const card = $('#shareCard', root);
  if (!card) return;
  Share.cfg().then(async (c) => {   // обновим список участников в фоне
    if (!c || !c.url || !navigator.onLine) return;
    try {
      const info = await Share.ping(c);
      const fresh = await Share.cfg();
      if (fresh && JSON.stringify(fresh.members) !== JSON.stringify(info.members)) {
        fresh.members = info.members;
        fresh.name = info.name;
        await Share.saveCfg(fresh);
        DB.me = info.name;
        const p = $('.muted.small', card);
        if (p) p.textContent = `${fresh.last ? `Обновлено: ${fmtDateTime(fresh.last)} · ` : ''}участники: ${info.members.join(', ')}`;
      }
    } catch (e) { /* покажется при следующей синхронизации */ }
  });
  card.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-share]');
    if (!b) return;
    const a = b.dataset.share;
    if (a === 'now') { b.disabled = true; await Share.run('manual'); b.disabled = false; rerender(); }
    if (a === 'log') shareLogSheet();
    if (a === 'off') {
      if (!(await ask('Выйти из общей тетради? Рецепты на этом телефоне останутся, но перестанут обновляться. Общая тетрадь у остальных не изменится.', 'Выйти', false))) return;
      await Share.disconnect();
      rerender();
    }
    if (a === 'connect') {
      const inv = parseInvite($('#shareCode', card).value);
      if (!inv) { toast('Код выглядит как «адрес#ключ» — скопируй его целиком'); return; }
      b.disabled = true;
      let info;
      try { info = await Share.ping(inv); } catch (err) { toast(err.message); b.disabled = false; return; }
      b.disabled = false;
      const mine = (await DB.all('recipes')).length;
      openSheet(`<h3 class="sheet-title">Привет, ${esc(info.name)}!</h3>
        <p>Сервер на связи. Участники: ${esc(info.members.join(', '))}.</p>
        <button class="btn wide" data-how="pull">Взять общую тетрадь</button>
        <p class="hint">Для нового участника: на этом телефоне будут рецепты и меню из общей тетради. То, что здесь сейчас (${mine} ${plural(mine, 'рецепт', 'рецепта', 'рецептов')}), заменится.</p>
        <button class="btn ghost wide" data-how="merge">Добавить мои рецепты в общую</button>
        <p class="hint">Для того, кто начинает общую тетрадь, или если здесь есть свои рецепты: всё отсюда отправится в общую тетрадь, одинаковые по названию не задвоятся.</p>
        <button class="btn ghost wide" data-close>Отмена</button>`, (s) => {
        s.addEventListener('click', async (ev) => {
          const h = ev.target.closest('[data-how]');
          if (!h) return;
          if (h.dataset.how === 'pull' && mine && !(await ask('Рецепты и меню на этом телефоне заменятся общими. Если здесь есть что-то своё — сначала сохрани копию. Продолжить?', 'Да, взять общую', true))) return;
          closeSheet();
          toast('Подключаюсь…');
          try {
            const ok = await Share.connect(inv, h.dataset.how);
            toast(ok ? 'Готово — тетрадь общая' : 'Подключилась, но обновить пока не вышло');
          } catch (err) { toast(err.message); }
          rerender();
        });
      });
    }
  });
}

/* ---------- Журнал изменений ---------- */
const LOG_VERBS = { add: 'добавил(а)', edit: 'изменил(а)', del: 'удалил(а)' };

async function shareLogSheet() {
  const c = await Share.cfg();
  if (!c) return;
  openSheet(`<h3 class="sheet-title">Журнал изменений</h3><div id="logBox"><p class="muted">Загружаю…</p></div>
    <button class="btn ghost wide" data-close>Закрыть</button>`, async (s) => {
    const box = $('#logBox', s);
    let log;
    try { log = (await (await Share.req(c, '/api/log?limit=200')).json()).log; } catch (e) { box.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
    if (!log.length) { box.innerHTML = '<p class="muted">Пока никто ничего не менял.</p>'; return; }
    let day = '';
    box.innerHTML = `<ul class="log-list">${log.map((it) => {
      const d = it.at.slice(0, 10);
      const head = d !== day ? `<li class="log-day">${esc(fmtDay(d, { day: 'numeric', month: 'long', weekday: 'short' }))}</li>` : '';
      day = d;
      const w = (STORE_WORDS[it.store] || ['', ''])[0];
      return `${head}<li class="log-item">
        <span class="log-time">${esc(it.at.slice(11, 16))}</span>
        <div><b>${esc(it.who)}</b> ${LOG_VERBS[it.action] || ''} ${esc(w)} <span class="log-title">${esc(it.title || '')}</span>
        ${it.hasPrev ? `<button class="chip-btn" data-restore="${it.id}">${it.action === 'del' ? 'Вернуть' : 'Прежняя версия'}</button>` : ''}</div></li>`;
    }).join('')}</ul>`;
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-restore]');
      if (!b) return;
      const it = log.find((x) => String(x.id) === b.dataset.restore);
      const msg = it.action === 'del'
        ? `Вернуть «${it.title}» в тетрадь? Фото, удалённые вместе с ним, могут не вернуться.`
        : `Вернуть «${it.title}» к версии до этой правки? Текущая версия тоже останется в журнале.`;
      if (!(await ask(msg, 'Вернуть', false))) return;
      try {
        const r = await (await Share.req(c, '/api/log/' + it.id)).json();
        const data = r.data;
        delete data._by;
        if (r.store === 'recipes' || r.store === 'finds' || r.store === 'places' || r.store === 'holidays' || r.store === 'notes') data.updated = Date.now();
        await DB.put(r.store, data);
        closeSheet();
        toast('Вернула');
        rerender();
      } catch (err) { toast(err.message); }
    });
  });
}

// подпись «кто последним правил» для карточек
function byLine(rec) {
  if (!DB.me || !rec || !rec._by) return '';
  const when = rec._u ? ` · ${fmtDateTime(rec._u)}` : '';
  return `<p class="by-line">Последняя правка: ${esc(rec._by === DB.me ? 'ты' : rec._by)}${esc(when)}</p>`;
}
