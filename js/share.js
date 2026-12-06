'use strict';
/* ===================== Общая тетрадь: синхронизация с сервером ===================== */
// Общие данные. «Готовлю сейчас», таймеры, настройки и личные рецепты остаются у каждого свои.
const SHARE_STORES = ['recipes', 'finds', 'notes', 'menu', 'places', 'holidays', 'prices', 'shopstate'];
const SHARE_KEYPATH = { menu: 'date', prices: 'key', shopstate: 'key' };
const STORE_WORDS = {
  recipes: ['рецепт', 'в рецепте'], finds: ['находку', 'в находке'], notes: ['заметку', 'в заметке'],
  menu: ['', 'в'], places: ['место', 'в месте'], holidays: ['праздник', 'в празднике']
};
const LOG_VERBS = { add: 'добавил(а)', edit: 'изменил(а)', del: 'удалил(а)', restore: 'вернул(а)', photo: 'добавил(а) фото', hide: 'убрал(а) в личные' };

// «kulinar.….sslip.io#ключ» или «https://…#ключ» → {url, key}
function parseInvite(code) {
  const s = String(code || '').trim().replace(/\s+/g, '');
  const i = s.indexOf('#');
  if (i < 1) return null;
  const host = s.slice(0, i).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const key = s.slice(i + 1);
  if (!host || key.length < 16) return null;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);   // для проверки на компьютере
  return { url: (local ? 'http://' : 'https://') + host, key };
}

const joinWords = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} и ${a[a.length - 1]}`);

// id фото, которые принадлежат личным рецептам — их на сервер не отправляем
function recipePhotoIds(r) {
  const ids = [...(r.photos || [])];
  if (r.cover) ids.push(r.cover);
  for (const s of r.stepItems || []) if (s.photo) ids.push(s.photo);
  return ids;
}

const Share = {
  busy: false,
  again: false,
  timer: null,
  pending: 0,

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
    this.countPending();
  },

  // собрать то, что изменилось здесь после прошлой отправки
  async localChanges(since) {
    const out = [];
    const restored = new Set(await DB.getMeta('shareRestored', []));
    for (const s of SHARE_STORES) {
      const kp = SHARE_KEYPATH[s] || 'id';
      for (const v of await DB.all(s)) {
        if ((v._u || 0) <= since || v._private) continue;
        const ch = { store: s, k: String(v[kp]), u: v._u, base: v._su || 0, data: v };
        if (restored.has(s + '|' + ch.k)) ch.restored = true;
        out.push(ch);
      }
    }
    for (const t of await DB.all('tombs')) {
      if ((t._u || 0) > since && (SHARE_STORES.includes(t.store) || t.store === 'photos')) out.push({ store: t.store, k: String(t.k), u: t._u, deleted: true, hide: !!t.hide });
    }
    return out;
  },

  async privatePhotos() {
    const ids = new Set();
    for (const r of await DB.all('recipes')) if (r._private) recipePhotoIds(r).forEach((x) => ids.add(x));
    return ids;
  },

  async countPending() {
    const c = await this.cfg();
    if (!c || !c.url) { this.pending = 0; return 0; }
    this.pending = (await this.localChanges(c.lastPush || 0)).length;
    this.mark();
    return this.pending;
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
      if (local && local._private) continue;              // личное не трогаем
      if (local && local._u === ch.u) {                   // это моя же версия — запоминаем, что сервер её принял
        if (local._su !== ch.u) await DB.rawPut(ch.store, { ...local, _su: ch.u });
        continue;
      }
      if (local && (local._u || 0) > ch.u) continue;      // здесь есть правка новее — уйдёт со следующей отправкой
      const tomb = await DB.get('tombs', ch.store + '|' + ch.k);
      if (!local && tomb && tomb._u >= ch.u) continue;
      if (ch.deleted) {
        if (local) { await DB.rawDel(ch.store, ch.k); n++; }
      } else {
        await DB.rawPut(ch.store, { ...ch.data, _u: ch.u, _su: ch.u });
        n++;
      }
    }
    return n;
  },

  async run(mode = 'auto') {
    const c = await this.cfg();
    if (!c || !c.url) return false;
    if (this.busy) { this.again = true; return false; }
    if (!navigator.onLine) {
      await this.countPending();
      if (mode === 'manual') toast('Нет интернета — изменения сохранены на телефоне');
      return false;
    }
    this.busy = true;
    this.mark(true);
    const started = Date.now();
    try {
      const changes = await this.localChanges(c.lastPush || 0);
      const priv = await this.privatePhotos();
      const photos = (await DB.keys('photos')).filter((id) => !priv.has(id));
      const res = await (await this.req(c, '/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor: c.cursor || 0, changes, photos })
      })).json();

      let applied = await this.apply(res.changes || []);
      for (const id of res.upload || []) {
        if (priv.has(id)) continue;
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
      if ((res.conflicts || []).length) await this.addConflicts(res.conflicts);
      await DB.setMeta('shareRestored', []);

      const fresh = (await this.cfg()) || c;
      Object.assign(fresh, { cursor: res.cursor, lastPush: started, last: Date.now(), error: '' });
      await this.saveCfg(fresh);
      await this.countPending();
      if (applied || (res.conflicts || []).length) this.refresh();
      if (mode === 'manual') toast(applied ? `Готово — обновлено: ${applied}` : 'Всё уже свежее');
      return true;
    } catch (e) {
      const fresh = (await this.cfg()) || c;
      fresh.error = e.message;
      await this.saveCfg(fresh);
      await this.countPending();
      if (mode !== 'auto') toast(e.message);
      return false;
    } finally {
      this.busy = false;
      this.mark(false);
      if (location.hash.startsWith('#/settings') && mode === 'auto') this.refresh();
      if (this.again) { this.again = false; this.touch(); }
    }
  },

  /* ----- конфликты: двое одновременно поменяли одну и ту же часть ----- */
  async conflicts() { return DB.getMeta('shareConflicts', []); },
  async addConflicts(list) {
    const all = await this.conflicts();
    for (const c of list) {
      const i = all.findIndex((x) => x.store === c.store && x.k === c.k);
      if (i >= 0) {   // к уже открытому конфликту добавляем новые части
        const old = all[i];
        for (const p of c.parts) if (!old.parts.some((q) => q.part === p.part)) old.parts.push(p);
        old.otherWho = c.otherWho || old.otherWho;
      } else all.push({ ...c, at: Date.now() });
    }
    await DB.setMeta('shareConflicts', all);
    const c = list[0];
    toast(`${c.otherWho || 'Кто-то'} одновременно с тобой изменил(а) «${c.title}» — посмотри, что оставить`);
  },
  async dropConflict(store, k) {
    await DB.setMeta('shareConflicts', (await this.conflicts()).filter((x) => !(x.store === store && x.k === k)));
  },

  // перерисовать экран, но не трогать формы, листы и «Готовлю», чтобы не потерять ввод
  refresh() {
    if (/\/(edit|new|cook)$/.test(location.hash) || document.querySelector('#sheet-root.open')) return;
    rerender();
  },

  // крутящаяся иконка во время обмена и точка, если что-то не отправилось
  mark(spin) {
    const t = document.querySelector('#tabbar [data-tab="settings"]');
    if (!t) return;
    if (spin !== undefined) t.classList.toggle('syncing', spin);
    Share.cfg().then((c) => {
      const stuck = !!(c && c.url && this.pending && (!navigator.onLine || c.error));
      t.classList.toggle('share-dot', stuck);
    });
  },

  // how: 'merge' — отправить своё и взять общее; 'pull' — заменить данные этого телефона общими
  async connect(inv, how) {
    const info = await this.ping(inv);
    const c = { url: inv.url, key: inv.key, name: info.name, members: info.members, cursor: 0, lastPush: 0, last: 0, error: '' };
    if (how === 'pull') {
      const keep = (await DB.all('recipes')).filter((r) => r._private);   // личные рецепты не трогаем
      const keepPhotos = [];
      for (const r of keep) for (const id of recipePhotoIds(r)) { const p = await DB.get('photos', id); if (p) keepPhotos.push(p); }
      for (const s of [...SHARE_STORES, 'photos', 'tombs']) await DB.rawClear(s);
      Photos.resetCache();
      await DB.rawPutMany('recipes', keep);
      await DB.rawPutMany('photos', keepPhotos);
      c.lastPush = Date.now();
    } else {
      // не отправляем копии того, что в общей тетради уже есть под тем же названием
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
          if (t && !v._private && map.has(t) && map.get(t) !== v.id) await DB.rawDel(store, v.id);
        }
      }
    }
    await this.saveCfg(c);
    await DB.setMeta('shareResync_1_17', true);
    DB.me = c.name;
    return this.run('connect');
  },

  async disconnect() {
    await DB.setMeta('share', null);
    await DB.setMeta('shareConflicts', []);
    DB.me = '';
    this.pending = 0;
    this.mark(false);
  },

  async init() {
    const c = await this.cfg();
    DB.me = (c && c.name) || '';
    DB.onChange = (store) => { if (SHARE_STORES.includes(store) || store === 'photos') this.touch(); };
    // v1.17: один раз забираем всё заново, чтобы у каждой записи появилась отметка версии для слияния правок
    if (c && c.url && !(await DB.getMeta('shareResync_1_17', false))) {
      c.cursor = 0;
      await this.saveCfg(c);
      await DB.setMeta('shareResync_1_17', true);
    }
    this.run('auto');
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.run('auto'); });
    window.addEventListener('online', () => this.run('auto'));
    window.addEventListener('offline', () => { this.mark(); if (location.hash.startsWith('#/settings')) this.refresh(); });
    setInterval(() => { if (!document.hidden) this.run('auto'); }, 60000);
    document.addEventListener('click', (e) => {   // кнопки конфликтов есть на разных экранах
      const b = e.target.closest('[data-conf]');
      if (b) conflictAction(b.dataset.conf, b.dataset.store, b.dataset.k);
    });
  }
};

/* ---------- Статус ---------- */
async function shareStatusHTML(c) {
  const n = await Share.countPending();
  const ch = (x) => `${x} ${plural(x, 'изменение', 'изменения', 'изменений')}`;
  if (!navigator.onLine) return `<p class="sync-state wait"><i></i>Нет связи — ${n ? `${ch(n)} сохранено на телефоне и уйдёт позже` : 'всё сохранено на телефоне'}</p>`;
  if (c.error && n) return `<p class="sync-state bad"><i></i>Ждут отправки: ${ch(n)}</p><p class="muted small">Не получилось отправить: ${esc(c.error)}</p>`;
  if (c.error) return `<p class="sync-state bad"><i></i>${esc(c.error)}</p>`;
  if (n) return `<p class="sync-state wait"><i></i>Ждут отправки: ${ch(n)}</p>`;
  return `<p class="sync-state ok"><i></i>Всё отправлено</p>`;
}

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
  const conf = await Share.conflicts();
  return `<section class="card" id="shareCard">
    <h2 class="card-title">Общая тетрадь</h2>
    <p class="muted small">Ты здесь как <b>${esc(c.name || '…')}</b>${c.members && c.members.length ? ` · участники: ${esc(c.members.join(', '))}` : ''}</p>
    ${await shareStatusHTML(c)}
    <p class="muted small" id="shareLast">${c.last ? `Обновлено: ${esc(fmtDateTime(c.last))}` : 'Ещё не обновлялось'}</p>
    ${conf.length ? `<div class="conf-list"><b>Нужно решить: ${conf.length}</b>${conf.map((x) => `<button class="conf-row" data-conf="view" data-store="${esc(x.store)}" data-k="${esc(x.k)}">«${esc(x.title)}» — ${esc(x.otherWho)} тоже ${esc(joinWords(x.parts.map((p) => p.label)))}</button>`).join('')}</div>` : ''}
    <button class="btn wide" data-share="log">${Icons.clock || ''} Журнал изменений</button>
    <button class="btn ghost wide" data-share="now">${Icons.refresh} Обновить сейчас</button>
    <button class="btn ghost wide" data-share="off">Выйти из общей тетради</button>
    <p class="hint">Общее: рецепты, находки, места, заметки, меню, праздники, цены и список покупок. У каждого свои: «Готовлю сейчас», таймеры и рецепты с отметкой «Только у меня».</p>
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
      const mine = (await DB.all('recipes')).filter((r) => !r._private).length;
      openSheet(`<h3 class="sheet-title">Привет, ${esc(info.name)}!</h3>
        <p>Сервер на связи. Участники: ${esc(info.members.join(', '))}.</p>
        <button class="btn wide" data-how="pull">Взять общую тетрадь</button>
        <p class="hint">Для нового участника: на этом телефоне будут рецепты и меню из общей тетради. То, что здесь сейчас (${mine} ${plural(mine, 'рецепт', 'рецепта', 'рецептов')}), заменится. Рецепты «Только у меня» останутся.</p>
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

/* ---------- Конфликты ---------- */
function confValueHTML(key, v) {
  if (v == null || v === '') return '<span class="muted">пусто</span>';
  if (key === 'stepItems') return `<pre>${esc(stepsToText(v))}</pre>`;
  if (key === 'photos') return `${v.length} фото`;
  if (key === 'fav') return v ? 'в избранном' : 'не в избранном';
  if (typeof v === 'object') return `<pre>${esc(JSON.stringify(v, null, 1))}</pre>`;
  return `<pre>${esc(String(v))}</pre>`;
}

// баннер в рецепте (и в любой карточке, где он нужен)
async function conflictBannerHTML(store, k) {
  const c = (await Share.conflicts()).find((x) => x.store === store && String(x.k) === String(k));
  if (!c) return '';
  return `<div class="banner conflict"><div><b>${esc(c.otherWho || 'Кто-то')} одновременно с тобой изменил(а) ${esc(joinWords(c.parts.map((p) => p.label)))}</b>
    <span>Сейчас сохранена твоя версия. Можно сравнить и, если нужно, взять ту, что сохранил(а) ${esc(c.otherWho || 'другой участник')}.</span></div>
    <div class="row-btns tight"><button class="btn small" data-conf="view" data-store="${esc(store)}" data-k="${esc(k)}">Сравнить</button><button class="btn small ghost" data-conf="keep" data-store="${esc(store)}" data-k="${esc(k)}">Оставить мою</button></div></div>`;
}

async function conflictAction(act, store, k) {
  const c = (await Share.conflicts()).find((x) => x.store === store && String(x.k) === String(k));
  if (!c) return;
  if (act === 'keep') { await Share.dropConflict(store, k); toast('Оставлена твоя версия'); rerender(); return; }
  const kp = SHARE_KEYPATH[store] || 'id';
  const cur = await DB.get(store, store === 'menu' ? k : k) || {};
  const who = c.otherWho || 'другого участника';
  if (act === 'take') {
    const rec = await DB.get(store, k);
    if (!rec) { await Share.dropConflict(store, k); return; }
    for (const p of c.parts) for (const [key, v] of Object.entries(p.other)) { if (v === null || v === undefined) delete rec[key]; else rec[key] = v; }
    if (store === 'recipes' && rec.stepItems && !c.parts.some((p) => 'steps' in p.other)) rec.steps = stepsToText(rec.stepItems);
    if ('updated' in rec) rec.updated = Date.now();
    await DB.put(store, rec);
    await Share.dropConflict(store, k);
    closeSheet();
    toast(`Взята версия: ${who}`);
    rerender();
    return;
  }
  // сравнить
  openSheet(`<h3 class="sheet-title">«${esc(c.title)}»</h3>
    <p class="muted">${esc(who)} и ты почти одновременно поменяли одно и то же. Сейчас сохранена твоя версия.</p>
    ${c.parts.map((p) => `<h4 class="conf-part">${esc(p.label[0].toUpperCase() + p.label.slice(1))}</h4>
      ${Object.keys(p.other).filter((key) => key !== 'steps' || !('stepItems' in p.other)).map((key) => `<div class="conf-cols">
        <div><span class="conf-who">Твоя</span>${confValueHTML(key, cur[key])}</div>
        <div><span class="conf-who">${esc(who)}</span>${confValueHTML(key, p.other[key])}</div></div>`).join('')}`).join('')}
    <button class="btn wide" data-conf="take" data-store="${esc(store)}" data-k="${esc(k)}">Взять версию: ${esc(who)}</button>
    <button class="btn ghost wide" data-conf="keep" data-store="${esc(store)}" data-k="${esc(k)}">Оставить мою</button>
    <button class="btn ghost wide" data-close>Решу позже</button>`);
  void kp;
}

/* ---------- Журнал изменений ---------- */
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
    const line = (it) => {
      const [w, inW] = STORE_WORDS[it.store] || ['', ''];
      const t = `<span class="log-title">${esc(it.title || '')}</span>`;
      if (it.action === 'edit' && it.parts && it.parts.length) return `изменил(а) ${esc(joinWords(it.parts))} ${esc(inW)} ${it.store === 'menu' ? t : `«${t}»`}`;
      if (it.action === 'photo') return `добавил(а) фото ${esc(inW)} «${t}»`;
      return `${LOG_VERBS[it.action] || ''} ${esc(w)} ${it.store === 'menu' ? t : `«${t}»`}`;
    };
    box.innerHTML = `<ul class="log-list">${log.map((it) => {
      const d = it.at.slice(0, 10);
      const head = d !== day ? `<li class="log-day">${esc(fmtDay(d, { day: 'numeric', month: 'long', weekday: 'short' }))}</li>` : '';
      day = d;
      return `${head}<li class="log-item">
        <span class="log-time">${esc(it.at.slice(11, 16))}</span>
        <div><b>${esc(it.who)}</b> ${line(it)}
        ${it.hasPrev ? `<button class="chip-btn" data-restore="${it.id}">${it.action === 'del' || it.action === 'hide' ? 'Вернуть' : 'Прежняя версия'}</button>` : ''}</div></li>`;
    }).join('')}</ul>`;
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-restore]');
      if (!b) return;
      const it = log.find((x) => String(x.id) === b.dataset.restore);
      const msg = it.action === 'del' || it.action === 'hide'
        ? `Вернуть «${it.title}» в общую тетрадь? Фото, удалённые вместе с ним, могут не вернуться.`
        : `Вернуть «${it.title}» к версии до этой правки? Текущая версия тоже останется в журнале.`;
      if (!(await ask(msg, 'Вернуть', false))) return;
      try {
        const r = await (await Share.req(c, '/api/log/' + it.id)).json();
        const data = r.data;
        const cur = await DB.get(r.store, r.k);
        delete data._by;
        data._su = cur ? cur._su : 0;     // правка поверх текущей версии
        delete data._private;
        if ('updated' in data) data.updated = Date.now();
        await DB.put(r.store, data);
        const tomb = await DB.get('tombs', r.store + '|' + r.k);
        if (tomb) await DB.rawDel('tombs', tomb.id);
        await DB.setMeta('shareRestored', [...new Set([...(await DB.getMeta('shareRestored', [])), r.store + '|' + r.k])]);
        closeSheet();
        toast('Вернула');
        rerender();
      } catch (err) { toast(err.message); }
    });
  });
}

// подпись «кто последним правил» для карточек
function byLine(rec) {
  if (!DB.me || !rec) return '';
  if (rec._private) return `<p class="by-line private">${Icons.lock || ''} Только у тебя — в общей тетради этого рецепта нет</p>`;
  if (!rec._by) return '';
  const when = rec._u ? ` · ${fmtDateTime(rec._u)}` : '';
  return `<p class="by-line">Последняя правка: ${esc(rec._by === DB.me ? 'ты' : rec._by)}${esc(when)}</p>`;
}

// сделать рецепт личным или снова общим
async function setRecipePrivate(rec, on) {
  if (on && !rec._private) {
    rec._private = true;
    await DB.rawPut('tombs', { id: 'recipes|' + rec.id, store: 'recipes', k: rec.id, _u: Date.now(), hide: true });
  } else if (!on && rec._private) {
    delete rec._private;
    const t = await DB.get('tombs', 'recipes|' + rec.id);
    if (t) await DB.rawDel('tombs', t.id);
  }
}
