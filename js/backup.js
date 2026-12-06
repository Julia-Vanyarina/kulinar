'use strict';
// Резервная копия: один файл .json со всеми рецептами, заметками, меню и фотографиями.
const BACKUP_STORES = ['recipes', 'finds', 'notes', 'menu', 'places', 'holidays', 'prices', 'shopstate', 'sessions'];

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function dataURLToBlob(dataURL) {
  const res = await fetch(dataURL);
  return res.blob();
}

const Backup = {
  async build() {
    const data = {};
    for (const s of BACKUP_STORES) data[s] = await DB.all(s);
    const photos = [];
    for (const p of await DB.all('photos')) {
      photos.push({ id: p.id, data: await blobToDataURL(p.blob) });
    }
    const obj = {
      app: 'kitchen-notebook',
      appVersion: self.APP_VERSION,
      exportedAt: new Date().toISOString(),
      counts: Object.fromEntries(BACKUP_STORES.map((s) => [s, data[s].length]).concat([['photos', photos.length]])),
      data,
      photos
    };
    const name = `kulinar-backup-${todayISO()}.json`;
    const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
    return { name, blob, counts: obj.counts };
  },

  canShareFile(name, blob) {
    try {
      const f = new File([blob], name, { type: 'application/json' });
      return !!(navigator.canShare && navigator.canShare({ files: [f] }));
    } catch (e) { return false; }
  },

  async share(name, blob) {
    const f = new File([blob], name, { type: 'application/json' });
    await navigator.share({ files: [f], title: name });
    await DB.setMeta('lastBackup', Date.now());
  },

  async download(name, blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
    await DB.setMeta('lastBackup', Date.now());
  },

  async read(file) {
    let obj;
    try { obj = JSON.parse(await file.text()); }
    catch (e) { throw new Error('Файл не читается — это точно копия тетради?'); }
    if (!obj || obj.app !== 'kitchen-notebook' || !obj.data) throw new Error('Это не резервная копия кулинарной тетради');
    obj.counts = this.check(obj);
    return obj;
  },

  // проверка содержимого: всё ли на месте и всё ли читается
  check(obj) {
    const bad = (why) => { throw new Error('Копия повреждена: ' + why + '. Восстанавливать из неё не стоит.'); };
    if (typeof obj.data !== 'object' || Array.isArray(obj.data)) bad('нет данных');
    const counts = {};
    for (const s of BACKUP_STORES) {
      const list = obj.data[s];
      if (list === undefined) { counts[s] = 0; continue; }   // в старых копиях части разделов нет
      if (!Array.isArray(list)) bad(`раздел «${s}» испорчен`);
      const key = STORES[s];
      if (list.some((x) => !x || typeof x !== 'object' || x[key] === undefined || x[key] === null)) bad(`в разделе «${s}» есть записи без номера`);
      counts[s] = list.length;
    }
    if ((obj.data.recipes || []).some((r) => typeof r.title !== 'string')) bad('есть рецепт без названия');
    const photos = obj.photos || [];
    if (!Array.isArray(photos) || photos.some((p) => !p || !p.id || typeof p.data !== 'string' || !p.data.startsWith('data:'))) bad('фото не читаются');
    counts.photos = photos.length;
    return counts;
  },

  // страховочная копия текущих данных внутри телефона — перед восстановлением
  async snapshot() {
    const data = {};
    for (const s of BACKUP_STORES) data[s] = await DB.all(s);
    const photos = await DB.all('photos');
    const counts = Object.fromEntries(BACKUP_STORES.map((s) => [s, data[s].length]).concat([['photos', photos.length]]));
    await DB.setMeta('restoreUndo', { at: Date.now(), data, photos, counts });
    return counts;
  },
  undoInfo: async () => { const u = await DB.getMeta('restoreUndo', null); return u ? { at: u.at, counts: u.counts } : null; },
  dropUndo: () => DB.setMeta('restoreUndo', null),

  async undo() {
    const u = await DB.getMeta('restoreUndo', null);
    if (!u) throw new Error('Страховочной копии нет');
    await this.replaceAll(u.data, u.photos);
    await this.dropUndo();
    return this.verify(u.counts);
  },

  async replaceAll(data, photos) {
    for (const s of BACKUP_STORES) await DB.clear(s);
    await DB.clear('photos');
    Photos.resetCache();
    for (const s of BACKUP_STORES) await DB.putMany(s, data[s] || []);
    await DB.putMany('photos', photos);
  },

  // сравнить, что получилось, с тем, что должно было быть
  async verify(expected) {
    const miss = [];
    for (const [s, n] of Object.entries(expected)) {
      const have = (await DB.keys(s)).length;
      if (have !== n) miss.push(`${s}: ${have} из ${n}`);
    }
    return miss;
  },

  async restore(obj) {
    const photos = [];
    for (const p of obj.photos || []) photos.push({ id: p.id, blob: await dataURLToBlob(p.data) });   // сначала всё прочитать, потом удалять
    await this.replaceAll(obj.data, photos);
    return this.verify(obj.counts);
  }
};
