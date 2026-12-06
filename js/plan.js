'use strict';
/* ===================== Планирование: копирование меню, отделы магазина, «ещё купить», оценки ===================== */

/* ---------- Копирование меню ---------- */
function weekDates(start) { return Array.from({ length: 7 }, (_, i) => addDays(start, i)); }

async function copyMenu(srcStart, dstStart, { days = [0, 1, 2, 3, 4, 5, 6], slots = SLOTS, replace = false } = {}) {
  let n = 0;
  for (const i of days) {
    const src = await DB.get('menu', addDays(srcStart, i));
    const items = (src ? src.items : []).filter((it) => slots.includes(it.slot));
    const date = addDays(dstStart, i);
    if (!items.length && !replace) continue;
    const dst = (await DB.get('menu', date)) || { date, items: [] };
    if (replace) dst.items = dst.items.filter((it) => !slots.includes(it.slot));
    // копии — отдельные блюда с новыми номерами: правка копии не трогает исходное меню
    for (const it of items) { dst.items.push({ ...it, id: uid() }); n++; }
    dst.items.sort((a, b) => SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot));
    if (dst.items.length) await DB.put('menu', dst); else if (await DB.get('menu', date)) await DB.del('menu', date);
  }
  return n;
}

async function copyMenuSheet(curStart) {
  const prev = addDays(curStart, -7);
  const label = (s) => `${fmtDay(s, { day: 'numeric', month: 'short' })} — ${fmtDay(addDays(s, 6), { day: 'numeric', month: 'short' })}`;
  const count = async (s) => { let n = 0; for (const d of weekDates(s)) { const x = await DB.get('menu', d); n += x ? x.items.length : 0; } return n; };
  const prevN = await count(prev);
  const curN = await count(curStart);
  openSheet(`<h3 class="sheet-title">Скопировать меню</h3>
    <div class="field"><span>Откуда</span>
      <div class="chips" id="cpFrom">
        <button type="button" class="chip on" data-from="prev">Прошлая неделя${prevN ? ` · ${prevN}` : ''}</button>
        <button type="button" class="chip" data-from="cur">Эта неделя${curN ? ` · ${curN}` : ''}</button>
        <button type="button" class="chip" data-from="pick">Другая…</button>
      </div>
      <input type="date" id="cpFromDate" value="${prev}" hidden>
    </div>
    <div class="field"><span>Куда</span>
      <div class="chips" id="cpTo">
        <button type="button" class="chip on" data-to="cur">Эта неделя</button>
        <button type="button" class="chip" data-to="next">Следующая</button>
        <button type="button" class="chip" data-to="pick">Другая…</button>
      </div>
      <input type="date" id="cpToDate" value="${curStart}" hidden>
      <p class="hint" id="cpRange"></p>
    </div>
    <div class="field"><span>Какие дни</span><div class="chips wrap" id="cpDays"></div></div>
    <div class="field"><span>Какие приёмы пищи</span><div class="chips wrap" id="cpSlots">${SLOTS.map((s) => `<button type="button" class="chip on" data-slot-c="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>
    <label class="check"><input type="checkbox" id="cpReplace"><span>Заменить то, что уже запланировано в эти дни</span></label>
    <p class="hint">Без этой отметки блюда добавятся к уже запланированным. Отметки «купила» и «есть дома» на новую неделю не переносятся.</p>
    <div class="row-btns"><button class="btn ghost" data-close>Отмена</button><button class="btn" data-go>Скопировать</button></div>`, (s) => {
    let from = prev, to = curStart;
    const dayOn = new Set([0, 1, 2, 3, 4, 5, 6]);
    const drawDays = () => {
      $('#cpDays', s).innerHTML = weekDates(from).map((d, i) => `<button type="button" class="chip ${dayOn.has(i) ? 'on' : ''}" data-day="${i}">${esc(fmtDay(d, { weekday: 'short' }))} ${esc(fmtDay(d, { day: 'numeric' }))}</button>`).join('');
      $('#cpRange', s).textContent = `Из ${label(from)} → в ${label(to)}`;
    };
    drawDays();
    s.addEventListener('click', (e) => {
      const f = e.target.closest('[data-from]');
      if (f) {
        $$('[data-from]', s).forEach((b) => b.classList.toggle('on', b === f));
        $('#cpFromDate', s).hidden = f.dataset.from !== 'pick';
        from = f.dataset.from === 'prev' ? prev : f.dataset.from === 'cur' ? curStart : $('#cpFromDate', s).value;
        drawDays();
      }
      const t = e.target.closest('[data-to]');
      if (t) {
        $$('[data-to]', s).forEach((b) => b.classList.toggle('on', b === t));
        $('#cpToDate', s).hidden = t.dataset.to !== 'pick';
        to = t.dataset.to === 'cur' ? curStart : t.dataset.to === 'next' ? addDays(curStart, 7) : $('#cpToDate', s).value;
        drawDays();
      }
      const d = e.target.closest('[data-day]');
      if (d) { const i = +d.dataset.day; if (dayOn.has(i)) dayOn.delete(i); else dayOn.add(i); d.classList.toggle('on'); }
      const sl = e.target.closest('[data-slot-c]');
      if (sl) sl.classList.toggle('on');
    });
    $('#cpFromDate', s).addEventListener('change', (e) => { from = e.target.value || from; drawDays(); });
    $('#cpToDate', s).addEventListener('change', (e) => { to = e.target.value || to; drawDays(); });
    $('[data-go]', s).onclick = async () => {
      if (from === to) { toast('Откуда и куда — одна и та же неделя'); return; }
      const slots = $$('[data-slot-c].on', s).map((b) => b.dataset.slotC);
      if (!dayOn.size || !slots.length) { toast('Выбери хотя бы один день и приём пищи'); return; }
      const replace = $('#cpReplace', s).checked;
      if (replace && !(await ask(`Заменить блюда в выбранные дни недели ${label(to)}?`, 'Заменить'))) return;
      const n = await copyMenu(from, to, { days: [...dayOn], slots, replace });
      closeSheet();
      state.menuStart = to;
      toast(n ? `Скопировано блюд: ${n}` : 'В выбранные дни копировать нечего');
      rerender();
    };
  });
}

/* ---------- Отделы магазина ---------- */
const DEPTS = ['Овощи, фрукты, зелень', 'Молочное и яйца', 'Мясо, птица, рыба', 'Хлеб', 'Бакалея', 'Для выпечки и сладкое', 'Специи и соусы', 'Замороженное', 'Напитки', 'Без категории'];
// порядок важен: сначала более точные правила («масло сливочное» раньше «масла»)
const DEPT_RULES = [
  [5, /ванил|сода|желатин|агар|разрыхл|дрожж|какао|шоколад|глюкозн|сироп|сгущ|посыпк|краситель|пудр|марципан|мастик|савоярди|печенье|кондитер/],
  [7, /заморож|морожен/],
  [1, /масло слив|сливочн.*масл|молок|сливк|сметан|творог|кефир|йогурт|ряженк|маскарпоне|сыр|моцарел|рикотт|пармез|брынз|яйц|желтк|яичн|белк(и|ов)? ?\(|простокваш|сливочный сыр/],
  [2, /фарш|говяд|свин|телят|кур(иц|ин)|индейк|филе|бекон|ветчин|колбас|сосис|сардел|рыб|лосос|сёмг|семг|форел|тунец|кревет|кальмар|мидии|мяс|утк|баран|печень|грудк|бедр/],
  [0, /банан|яблок|лимон|лайм|апельсин|мандарин|грейпфр|клубник|малин|ягод|черник|голубик|вишн|черешн|груш|виноград|персик|абрикос|слив(а|ы)(?![а-я])|киви|манго|ананас|гранат|авокадо|морков|картоф|картош|лук|чеснок|помидор|томат(?!н)|черри|огур|перец болгар|сладкий перец|капуст|кабач|баклаж|тыкв|свекл|свёкл|редис|зелен|укроп|петруш|кинз|базилик|шпинат|руккол|салат|сельдер|брокколи|цветн|имбир|мят|шампиньон|гриб|спарж|фенхел|порей/],
  [3, /хлеб|батон|багет|лаваш|булк|булоч|тортиль|чиабатт|пита(?![а-я])/],
  [6, /перец|соль|паприк|специ|приправ|мускат|гвоздик|кардамон|куркум|лавров|зира|кумин|хмели|орегано|тимьян|розмарин|корица|карри|соус|кетчуп|майонез|горчиц|уксус|соев/],
  [8, /вода|сок(?![а-я])|вино|коньяк|ликёр|ликер|ром(?![а-я])|кофе|чай|лимонад|газиров|амаретто/],
  [4, /мук|сахар|крахмал|рис|греч|макарон|спагет|лазан|паст(а|ы)(?![а-я])|круп|овсян|хлопь|манк|булгур|кускус|чечевиц|фасол|нут|горох|масло|консерв|томатн|мед(?![а-я])|орех|миндал|фундук|арахис|кешью|фисташ|изюм|курага|чернослив|финик|кокос|семечк|кунжут|семена|лапша|сухар|панировк/]
];
const deptKey = (name) => String(name || '').toLowerCase().replace(/ё/g, 'е').replace(/\s*\([^)]*\)/g, '').trim();
function guessDept(name) {
  const n = deptKey(name);
  for (const [d, re] of DEPT_RULES) if (re.test(n)) return d;
  return DEPTS.length - 1;
}
async function deptMap() { const x = await DB.get('shopstate', 'shop:depts'); return (x && x.map) || {}; }
async function setDept(name, d) {
  const x = (await DB.get('shopstate', 'shop:depts')) || { key: 'shop:depts', map: {} };
  x.map = { ...x.map, [deptKey(name)]: d };
  await DB.put('shopstate', x);
}

/* ---------- «Ещё купить»: продукты не для меню (общий список) ---------- */
async function extraList() { return (await DB.get('shopstate', 'shop:extra')) || { key: 'shop:extra', items: [] }; }
async function addExtra(text, from) {
  const x = await extraList();
  const t = String(text || '').trim();
  if (!t) return false;
  if (x.items.some((i) => i.text.toLowerCase() === t.toLowerCase() && !i.done)) return false;
  x.items = [...x.items, { id: uid(), text: t, done: false, from: from || '' }];
  await DB.put('shopstate', x);
  return true;
}

/* ---------- Оценка результата после готовки ---------- */
const RATE_KEYS = [['taste', 'Вкус'], ['look', 'Внешний вид'], ['texture', 'Текстура'], ['difficulty', 'Сложность']];
const starsHTML = (n, max = 5) => `<span class="stars">${'★'.repeat(Math.round(n || 0))}<i>${'★'.repeat(max - Math.round(n || 0))}</i></span>`;

function rateSheet(r, x, done) {
  const cur = x.rating || {};
  openSheet(`<h3 class="sheet-title">Как получилось?</h3>
    <p class="muted small">Необязательно — можно просто закрыть. Оценка сохранится в рецепте, её увидят все в общей тетради.</p>
    ${RATE_KEYS.map(([k, l]) => `<div class="rate-row"><span>${l}${k === 'difficulty' ? ' <i>(1 — легко)</i>' : ''}</span><div class="rate" data-rk="${k}">${[1, 2, 3, 4, 5].map((v) => `<button type="button" data-v="${v}" class="${cur[k] >= v ? 'on' : ''}">★</button>`).join('')}</div></div>`).join('')}
    <label class="field"><span>Комментарий</span><textarea id="rateNote" rows="3" placeholder="Что получилось, что поменять в следующий раз">${esc(cur.comment || x.note || '')}</textarea></label>
    <div class="row-btns"><button class="btn ghost" data-skip>Пропустить</button><button class="btn" data-save>Сохранить</button></div>`, (s) => {
    const val = { ...cur };
    s.addEventListener('click', (e) => {
      const b = e.target.closest('.rate button');
      if (!b) return;
      const k = b.parentElement.dataset.rk;
      const v = +b.dataset.v;
      val[k] = val[k] === v ? 0 : v;
      $$('button', b.parentElement).forEach((x2) => x2.classList.toggle('on', +x2.dataset.v <= val[k]));
    });
    $('[data-skip]', s).onclick = () => { closeSheet(); done(); };
    $('[data-save]', s).onclick = async () => {
      val.comment = $('#rateNote', s).value.trim();
      await saveRating(r.id, x, val);
      closeSheet();
      toast('Оценка сохранена');
      done();
    };
  });
}

async function saveRating(recipeId, x, val) {
  const fresh = await DB.get('sessions', x.id);
  if (fresh) { fresh.rating = val; if (val.comment) fresh.note = val.comment; await DB.put('sessions', fresh); }
  const r = await DB.get('recipes', recipeId);
  if (!r) return;
  const entry = {
    id: x.id, at: x.finished || Date.now(), who: DB.me || '', servings: x.target || null, unit: r.yieldUnit || '',
    taste: val.taste || 0, look: val.look || 0, texture: val.texture || 0, difficulty: val.difficulty || 0,
    comment: val.comment || '', photos: x.photos || []
  };
  r.ratings = [...(r.ratings || []).filter((e) => e.id !== x.id), entry];
  r.updated = Date.now();
  await DB.put('recipes', r);
}

// сводка оценок для рецепта: средние и список (свои и других участников)
function ratingsHTML(r, ownSessionIds) {
  const list = (r.ratings || []).filter((e) => e.taste || e.look || e.texture || e.difficulty || e.comment);
  if (!list.length) return '';
  const avg = (k) => { const v = list.map((e) => e[k]).filter(Boolean); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
  const sum = RATE_KEYS.map(([k, l]) => (avg(k) ? `<span>${l}: <b>${fmtAmount(Math.round(avg(k) * 10) / 10)}</b></span>` : '')).filter(Boolean).join('');
  const others = list.filter((e) => !ownSessionIds.has(e.id)).sort((a, b) => b.at - a.at);
  return `<div class="rate-sum">${sum}<small>${list.length} ${plural(list.length, 'оценка', 'оценки', 'оценок')}</small></div>
    ${others.length ? `<ul class="hist-list">${others.map((e) => `<li><div><b>${esc(fmtDay(isoOf(new Date(e.at)), { day: 'numeric', month: 'long', year: 'numeric' }))}${e.who ? ` · ${esc(e.who)}` : ''}</b>
      <span>${e.taste ? `вкус ${starsHTML(e.taste)}` : ''}${e.servings ? ` · ${fmtAmount(e.servings)} ${esc(e.unit || 'порц.')}` : ''}</span>
      ${e.comment ? `<i>${esc(e.comment)}</i>` : ''}
      ${(e.photos || []).length ? `<div class="hist-photos small">${e.photos.map((p) => `<img data-photo="${esc(p)}" data-act="zoom" alt="">`).join('')}</div>` : ''}</div></li>`).join('')}</ul>` : ''}`;
}
