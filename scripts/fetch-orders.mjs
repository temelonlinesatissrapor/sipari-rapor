#!/usr/bin/env node
// Entegra'dan siparişleri çekip docs/data altına aylık dosyalar halinde kaydeder.
//
// Ortam değişkenleri:
//   ENTEGRA_EMAIL, ENTEGRA_PASSWORD  (zorunlu) Entegra API kullanıcısı
//   DASHBOARD_PASSWORD               (önerilir) veri dosyalarını şifreler
//   DASHBOARD_USERS                  (isteğe bağlı) her satırda ad:şifre — kişiye özel giriş
//   START_DATE, END_DATE             (isteğe bağlı) YYYY-MM-DD; boşsa son LOOKBACK_DAYS gün
//   LOOKBACK_DAYS                    (isteğe bağlı) varsayılan 7
import path from 'node:path';
import { existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ENTEGRA, DEFAULT_LOOKBACK_DAYS, DEEP_LOOKBACK_DAYS, DEEP_RUN_BEFORE_UTC_HOUR, TIMEZONE, FIELDS, SKIP_MONTHS } from './config.mjs';
import { normalizeOrder, extractList, pick, parseDate } from './lib/normalize.mjs';
import { Store } from './lib/store.mjs';
import { writeUsers } from './lib/users.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'docs', 'data');

const env = (k) => (process.env[k] || '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function todayTR() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
}
function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function isYmd(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

// Uzun aralıkları en fazla 7 günlük, ay sınırını aşmayan parçalara böler.
// Entegra yavaş yanıt verdiği için her parça bitince kaydedilir.
function chunks(start, end) {
  const out = [];
  let s = start;
  while (s <= end) {
    const monthEnd = addDays(`${addDays(`${s.slice(0, 7)}-28`, 4).slice(0, 7)}-01`, -1);
    const weekEnd = addDays(s, 6);
    let e = monthEnd < end ? monthEnd : end;
    if (weekEnd < e) e = weekEnd;
    out.push([s, e]);
    s = addDays(e, 1);
  }
  return out;
}

async function request(url, opts = {}, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(45000) });
      if (res.status >= 500 && i < tries) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (i >= tries) throw err;
      const wait = 2000 * 2 ** (i - 1);
      log(`  ↻ ${err.message} — ${wait / 1000} sn sonra tekrar (${i}/${tries - 1})`);
      await sleep(wait);
    }
  }
}

async function getToken(email, password) {
  const res = await request(ENTEGRA.baseUrl + ENTEGRA.tokenPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  const token = body.access || body.token || body.access_token;
  if (!res.ok || !token) {
    throw new Error(`Entegra girişi başarısız (HTTP ${res.status}). E-posta/şifreyi ve API yetkisini kontrol edin.`);
  }
  return token;
}

// Kontrol için pazaryeri ve durum DEĞERLERİNİ sayılarıyla yazar (kişisel veri içermez)
const finalSg = new Map();
const seenSummary = { mp: new Map(), st: new Map(), combo: new Map(), stf: new Map(), istf: new Map(), noItems: 0, noCustomer: 0, total: 0 };
// Durumla ilgili TÜM alanların değerleri sayılır (hangi alanın iade/iptali gösterdiğini bulmak için).
// Serbest metin olabilecek alanlar (not, açıklama, sebep) ve uzun değerler alınmaz: kişisel veri yazdırılmaz.
const STATUS_KEY = /status|state|durum|cancel|iptal|iade|refund|return|claim/i;
const FREE_TEXT_KEY = /note|reason|desc|message|comment|aciklama|sebep|address|name_surname|phone|mail/i;
function countStatusFields(obj, map, prefix = '') {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (!STATUS_KEY.test(k) || FREE_TEXT_KEY.test(k)) continue;
    if (v !== null && typeof v === 'object') continue;
    const val = v === null || v === '' ? '(boş)' : String(v);
    if (val.length > 40 || /@|\d{10,}/.test(val)) continue;
    const key = `${prefix}${k} = ${val}`;
    map.set(key, (map.get(key) || 0) + 1);
  }
}
function summarize(raw) {
  for (const o of raw) {
    const n = normalizeOrder(o);
    if (!n) continue;
    const mk = `${pick(o, FIELDS.marketplace) ?? '?'} → ${n.mpLabel}`;
    const sk = `${n.status || '?'} → ${n.sg}`;
    seenSummary.mp.set(mk, (seenSummary.mp.get(mk) || 0) + 1);
    seenSummary.st.set(sk, (seenSummary.st.get(sk) || 0) + 1);
    countStatusFields(o, seenSummary.stf);
    // Entegra'nın kendi durum kodu ile pazaryeri durumunun birlikte dağılımı
    const ck = ['status', 'order_status', 'status_name', 'store_order_status_name'].filter((k) => o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object' && String(o[k]).length <= 40).map((k) => `${k}=${o[k]}`).join(' | ');
    if (ck) seenSummary.combo.set(ck, (seenSummary.combo.get(ck) || 0) + 1);
    const its = pick(o, FIELDS.items);
    if (Array.isArray(its)) its.forEach((it) => countStatusFields(it, seenSummary.istf, 'ürün.'));
    if (!n.items.length) seenSummary.noItems++;
    if (!n.customer) seenSummary.noCustomer++;
    seenSummary.total++;
  }
}
function printSummary() {
  const top = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `    ${k}: ${v}`).join('\n');
  if (!seenSummary.total) return;
  log(`Pazaryeri eşleştirmesi (Entegra değeri → rapordaki ad):\n${top(seenSummary.mp)}`);
  log(`Durum eşleştirmesi (Entegra değeri → grup):\n${top(seenSummary.st)}`);
  const top60 = (m) => [...m].sort((a, b) => a[0].localeCompare(b[0], 'tr')).slice(0, 80).map(([k, v]) => `    ${k}: ${v}`).join('\n');
  if (finalSg.size) log(`Rapordaki sonuç (Entegra kodu 9 = iade/iptal dahil): ${['teslim', 'kargo', 'yeni', 'kismi', 'iade', 'iptal'].filter((k) => finalSg.has(k)).map((k) => `${k} ${finalSg.get(k)}`).join(' · ')} · iade+iptal toplam ${(finalSg.get('iade') || 0) + (finalSg.get('iptal') || 0)}`);
  if (seenSummary.combo.size) log(`Durum birleşimleri (Entegra kodu | pazaryeri durumu):\n${top60(seenSummary.combo)}`);
  if (seenSummary.stf.size) log(`Durum alanları (sipariş):\n${top60(seenSummary.stf)}`);
  if (seenSummary.istf.size) log(`Durum alanları (ürün satırı):\n${top60(seenSummary.istf)}`);
  if (seenSummary.noCustomer) log(`⚠ ${seenSummary.noCustomer}/${seenSummary.total} siparişte müşteri adı boş geldi.`);
  if (seenSummary.noItems) log(`⚠ ${seenSummary.noItems}/${seenSummary.total} siparişte ürün satırı okunamadı.`);
}

const rawId = (o) => String(pick(o, FIELDS.id) ?? pick(o, FIELDS.orderNo) ?? JSON.stringify(o).slice(0, 200));
const rawDay = (o) => parseDate(pick(o, FIELDS.date))?.date;

async function fetchRange(token, start, end, onFirst) {
  const all = [];
  let reported = null;
  const seen = new Set();
  let warnedRange = false;
  for (let page = 1; page <= ENTEGRA.maxPages; page++) {
    const url = ENTEGRA.baseUrl + ENTEGRA.ordersPath
      .replace('{page}', page).replace('{start}', start).replace('{end}', end);
    const t0 = Date.now();
    const res = await request(url, { headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' } });
    if (res.status === 404) break; // sayfa bitti
    if (!res.ok) throw new Error(`Sipariş listesi alınamadı (HTTP ${res.status}) — ${start}…${end} sayfa ${page}`);
    const body = await res.json();
    const list = extractList(body);
    if (page === 1 && list.length && onFirst) onFirst(list[0], body);
    if (page === 1 && body && typeof body === 'object' && Number.isFinite(+body.totalOrder)) reported = +body.totalOrder;

    const fresh = list.filter((o) => !seen.has(rawId(o)));
    fresh.forEach((o) => seen.add(rawId(o)));
    const days = list.map(rawDay).filter(Boolean).sort();
    const span = days.length ? ` (tarihler ${days[0]} … ${days[days.length - 1]})` : '';
    log(`  sayfa ${page}: ${list.length} sipariş, ${fresh.length} yeni${span} — ${((Date.now() - t0) / 1000).toFixed(1)} sn`);

    // Güvenlik freni 1: aynı siparişler tekrar geliyorsa sayfalama çalışmıyordur
    if (list.length && !fresh.length) { log('  ⚠ Bu sayfadaki siparişlerin hepsi daha önce geldi; sayfalama sona erdi sayılıyor.'); break; }

    // Güvenlik freni 2: Entegra tarih filtresini yok sayıyorsa aralık dışına çıkınca dur
    const inRange = days.filter((d) => d >= start && d <= end).length;
    if (days.length && inRange < days.length && !warnedRange) {
      warnedRange = true;
      log(`  ⚠ Entegra istenen aralığın dışında siparişler de gönderiyor; yalnızca ${start} … ${end} arası kaydedilecek.`);
    }
    if (days.length && days[days.length - 1] < start) { log('  Tüm sayfa başlangıç tarihinden eski; durduruluyor.'); break; }

    all.push(...fresh);
    const hasNextField = body && typeof body === 'object' && !Array.isArray(body) && 'next' in body;
    if (!list.length || (hasNextField && !body.next)) break;
    await sleep(ENTEGRA.pageDelayMs);
  }
  if (reported !== null) {
    if (all.length < reported) log(`  ⚠ Entegra bu aralıkta ${reported} sipariş bildirdi ama ${all.length} sipariş alınabildi (${reported - all.length} eksik).`);
    else log(`  Entegra'nın bildirdiği: ${reported} sipariş · alınan: ${all.length}`);
  }
  // Aralığın tamamı eksiksiz alındı mı? (Entegra'nın bildirdiği sayı kadar sipariş geldiyse evet)
  all.complete = reported !== null && all.length >= reported;
  return all;
}

async function main() {
  const email = env('ENTEGRA_EMAIL');
  const password = env('ENTEGRA_PASSWORD');
  if (!email || !password) {
    console.error('ENTEGRA_EMAIL ve ENTEGRA_PASSWORD tanımlı değil. GitHub > Settings > Secrets bölümüne ekleyin.');
    process.exit(1);
  }
  const dashPass = env('DASHBOARD_PASSWORD');
  if (!dashPass) log('⚠ DASHBOARD_PASSWORD tanımlı değil: veriler ŞİFRESİZ kaydedilecek.');

  // Kullanıcı listesi her çalışmada yenilenir (Entegra'ya bağlanılamasa bile)
  const userCount = await writeUsers(DATA_DIR, process.env.DASHBOARD_USERS || '', dashPass, log);
  log(userCount ? `Kullanıcı listesi güncellendi: ${userCount} kullanıcı.` : 'Kullanıcı listesi tanımlı değil: rapor şifresiyle giriş yapılır.');

  // Hariç tutulan aylar: daha önce çekilmiş dosyaları silinir, yeniden çekilmez
  const skip = new Set(SKIP_MONTHS || []);
  for (const m of skip) {
    const f = path.join(DATA_DIR, `${m}.json`);
    if (existsSync(f)) { unlinkSync(f); log(`${m} hariç tutulan ay: daha önce çekilen siparişleri silindi (bu ay Excel özetinden gelir).`); }
  }

  const end = isYmd(env('END_DATE')) ? env('END_DATE') : todayTR();
  // Tarih verilmediyse: sabah çalışması son DEEP_LOOKBACK_DAYS günü (iade/iptal güncellemesi),
  // gün içindeki çalışmalar son DEFAULT_LOOKBACK_DAYS günü çeker.
  const deep = !process.env.LOOKBACK_DAYS && new Date().getUTCHours() < DEEP_RUN_BEFORE_UTC_HOUR;
  const lookback = deep ? DEEP_LOOKBACK_DAYS : DEFAULT_LOOKBACK_DAYS;
  const start = isYmd(env('START_DATE')) ? env('START_DATE') : addDays(end, -(lookback - 1));
  if (!isYmd(env('START_DATE'))) log(deep ? `Sabah çalışması: iade/iptal güncellemesi için son ${lookback} gün yeniden çekiliyor.` : `Son ${lookback} gün çekiliyor.`);
  if (start > end) throw new Error(`Başlangıç (${start}) bitişten (${end}) sonra olamaz.`);
  log(`Tarih aralığı: ${start} → ${end}`);

  const token = await getToken(email, password);
  log('Entegra girişi tamam.');

  const store = new Store(DATA_DIR, dashPass);
  let showedKeys = false;
  let added = 0;
  let updated = 0;
  let fetched = 0;
  const skipped = new Set();
  const parts = chunks(start, end).filter(([s]) => {
    if (!skip.has(s.slice(0, 7))) return true;
    if (!skipped.has(s.slice(0, 7))) log(`▸ ${s.slice(0, 7)} hariç tutulan ay, atlandı.`);
    skipped.add(s.slice(0, 7));
    return false;
  });
  if (!parts.length) {
    await new Store(DATA_DIR, dashPass).writeManifest({ lastRun: { start, end, fetched: 0, added: 0, updated: 0 } });
    log('Çekilecek ay kalmadı (seçilen aralık tamamen hariç tutulan aylarda).');
    return;
  }

  // Her ay bittiğinde hemen kaydedilir: iş yarıda kesilse bile o ana kadar çekilenler kaybolmaz.
  for (const [i, [s, e]] of parts.entries()) {
    log(`▸ ${s} … ${e}  (${i + 1}/${parts.length})`);
    const raw = await fetchRange(token, s, e, (first, body) => {
      if (showedKeys) return;
      showedKeys = true;
      if (body && !Array.isArray(body)) log('  Yanıt alanları:', Object.keys(body).join(', '));
      // Yalnızca alan ADLARI yazdırılır (değerler değil) — alan eşlemesini kontrol etmek için
      log('  Örnek sipariş alanları:', Object.keys(first).join(', '));
      const items = pick(first, FIELDS.items);
      if (Array.isArray(items) && items[0]) log('  Örnek ürün satırı alanları:', Object.keys(items[0]).join(', '));
      else log('  ⚠ Ürün satırı bulunamadı. Gelen değer türü:', Array.isArray(items) ? 'boş liste' : typeof items);
    });
    summarize(raw);

    const parsed = raw.map(normalizeOrder).filter(Boolean);
    parsed.forEach((o) => finalSg.set(o.sg, (finalSg.get(o.sg) || 0) + 1));
    const orders = parsed.filter((o) => o.date >= s && o.date <= e);
    const skipped = raw.length - parsed.length;
    const outside = parsed.length - orders.length;
    fetched += orders.length;
    if (skipped || outside) log(`  ${skipped ? `${skipped} tarihsiz` : ''}${skipped && outside ? ', ' : ''}${outside ? `${outside} aralık dışı` : ''} sipariş atlandı.`);

    const month = s.slice(0, 7);
    let previous = [];
    try {
      previous = await store.readMonth(month);
    } catch (err) {
      if (err.code !== 'DECRYPT') throw err;
      // Ana şifre değişmiş: eski dosya artık kimse tarafından açılamaz, yeni şifreyle baştan yazılır
      log(`  ⚠ ${month} eski şifreyle kaydedilmiş; yeni şifreyle baştan yazılıyor. Ayın tamamı için başlangıç tarihini ${month}-01 yapıp çekin.`);
    }
    const existing = new Map(previous.map((o) => [o.id, o]));
    // Entegra'da artık bulunmayan eski kayıtlar (silinmiş, değişimle yenilenmiş, birleştirilmiş)
    // bu aralık eksiksiz çekildiyse temizlenir; yoksa aynı sipariş iki kez sayılır.
    if (raw.complete) {
      const fetchedIds = new Set(parsed.map((o) => o.id));
      const stale = previous.filter((o) => o.date >= s && o.date <= e && !fetchedIds.has(o.id));
      if (stale.length) {
        stale.forEach((o) => existing.delete(o.id));
        log(`  ${stale.length} eski kayıt Entegra'da artık bulunmadığı için silindi: ${stale.slice(0, 10).map((o) => o.no || o.id).join(', ')}${stale.length > 10 ? ' …' : ''}`);
      }
    }
    for (const o of orders) {
      if (existing.has(o.id)) updated++; else added++;
      existing.set(o.id, o);
    }
    const list = [...existing.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    if (list.length) {
      await store.writeMonth(month, list);
      await store.writeManifest({ lastRun: { start, end, fetched, added, updated, completedUntil: e } });
    }
    log(`  ✓ ${month} kaydedildi: ${list.length} sipariş`);
  }

  const manifest = await store.writeManifest({ lastRun: { start, end, fetched, added, updated } });
  if (manifest.staleMonths?.length) {
    log(`⚠ Şu aylar eski şifreyle kaydedildiği için raporda gösterilmiyor: ${manifest.staleMonths.join(', ')}`);
    log(`  Bunları geri getirmek için Run workflow'da başlangıç tarihini ${manifest.staleMonths[0]}-01 yapıp çalıştırın.`);
  }
  printSummary();
  log(`Bitti: ${added} yeni, ${updated} güncellenen sipariş.`);
}

main().catch((err) => {
  console.error('HATA:', err.message);
  process.exit(1);
});
