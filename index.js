// FridgeWise notifier: reads each user's data from Firestore and sends push notifications.
// Runs on GitHub Actions (see .github/workflows/notify.yml).
const admin = require('firebase-admin');

const FORCE = process.env.FORCE === '1';
// Fun nudges: up to 4 a day. {name} becomes the user's nickname.
// Each slot is a time of day with 6 messages. The 'from' and 'to' times decide
// where the random send time of each nudge is picked.
const SLOTS = [
  { from: '09:00', to: '11:30', msgs: [
    ['Good morning {name}! ☀️', 'Quick peek at the fridge before you go. Anything to use up today?'],
    ['Selamat pagi {name}! 🍳', 'Sarapan apa hari ni? Check peti dulu, jangan lupa yang nak expired!'],
    ['Rise and shine {name}!', 'Eat what’s expiring first, save some RM, start the day right!'],
    ['Morning {name}! ☕', 'Coffee in hand, fridge in sight, check it now and do it right!'],
    ['Pagi {name}! 🌤️', 'Sebelum keluar, jenguk peti. Makanan nak luput jangan lupa habiskan!'],
    ['New day, new plan 🍞', 'What’s the oldest thing in your fridge, {name}? Eat that first today!']
  ] },
  { from: '12:30', to: '14:30', msgs: [
    ['Lunch time, {name}! 🍛', 'Leftovers say hi! Eat me today, don’t let me go, your wallet will say thank you so!'],
    ['Dah lunch ke {name}? 😋', 'Lauk semalam rindu you. Makan sebelum basi, perut kenyang, poket pun happy!'],
    ['Hi {name}! Your fridge is calling 🧊', 'Open me, open me, what’s inside? Come take a peek, it’s quick, no need to hide!'],
    ['Lunch break, {name}! 🍱', 'Skip the takeaway if there’s food at home. Fridge first, then decide!'],
    ['Tengah lapar ke {name}? 🍜', 'Tengok peti dulu, mungkin ada lauk tunggu. Jimat duit, jimat hati!'],
    ['Midday check ✅', '{name}, one look at your fridge now means less waste tonight!']
  ] },
  { from: '16:00', to: '18:00', msgs: [
    ['Heading home, {name}? 🛒', 'Check your grocery list first. Don’t buy twice, saving RM is nice!'],
    ['Nak singgah pasar? 🛒', 'Tengok list dulu {name}, jangan beli dua kali, duit jimat hati happy!'],
    ['Veggies feeling wilty? 🥬', 'Cook me tonight, make it right, no waste in sight!'],
    ['Before you shop, {name} 🛍️', 'Open the app, check the list, then buy. Don’t buy twice, be wise!'],
    ['Balik kerja nanti 🛵', 'Sayur dengan lauk dah ada ke {name}? Check dulu sebelum beli lagi!'],
    ['Snack time? 🍪', '{name}, is there something in the fridge that needs saving? Take a look!']
  ] },
  { from: '19:00', to: '21:30', msgs: [
    ['Dinner plan, {name}? 🍽️', 'Use what’s expiring first. Scan, tap, done. Less waste, more taste!'],
    ['Malam ni masak apa? 🍲', 'Sayur dah layu? Masak hari ni {name}, jangan tunggu esok, nanti merajuk!'],
    ['Quick fridge check 😎', 'Two minutes only, {name}. Then relax and chill.'],
    ['Dinner time, {name}! 🍛', 'Cook what’s about to expire. Less waste, more taste!'],
    ['Dah makan malam? 🥘', 'Habiskan lauk yang nak luput dulu {name}, esok kita mula fresh!'],
    ['Evening wrap-up 🌙', 'Quick scan before bed, {name}: anything expiring tomorrow? Plan it now!']
  ] }
];

function localParts(tz, now) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}
function days(a, b) { // whole days from date b to date a (YYYY-MM-DD)
  const A = a.split('-').map(Number), B = b.split('-').map(Number);
  return Math.round((Date.UTC(A[0], A[1] - 1, A[2]) - Date.UTC(B[0], B[1] - 1, B[2])) / 864e5);
}
function expiryMessages(a, log, date, hm) {
  const pro = a.plan && a.plan !== 'free';
  const rt = pro && /^\d\d:\d\d$/.test(a.rtime || '') ? a.rtime : '08:00';
  const rd = pro ? Math.min(7, Math.max(1, a.remind || 1)) : 1;
  if (hm < rt) return [];
  return (a.items || [])
    .filter(i => i.st === 'in' && !log.exp.includes(i.id))
    .map(i => ({ i, d: days(i.e, date) }))
    .filter(x => x.d <= rd && x.d >= -2)
    .sort((x, y) => x.d - y.d)
    .slice(0, Math.max(0, 3 - log.exp.length))
    .map(({ i, d }) => {
      log.exp.push(i.id);
      return {
        type: 'exp',
        title: d < 0 ? `${i.n} has passed its date` : d === 0 ? `${i.n} expires today` : `${i.n} expires in ${d} day${d > 1 ? 's' : ''}`,
        body: d < 0 ? 'Did you eat it or throw it away? Open FridgeWise to confirm.' : 'Cook, eat or freeze it before it goes to waste.'
      };
    });
}
const LATEST = '21:30';   // no fun nudges after this time
const MIN_GAP = 90;       // at least 90 minutes between two fun nudges
const mins = t => parseInt(t.slice(0, 2), 10) * 60 + parseInt(t.slice(3), 10);
function pickTime(slot) { // a random time inside the slot, leaving 20 minutes before the end
  const a = mins(slot.from), b = Math.max(a, mins(slot.to) - 20);
  const x = a + Math.floor(Math.random() * (b - a + 1));
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
}
// The 1st nudge of the day becomes due at its random time, the 2nd at its time, and so on.
// If GitHub runs late, the nudge is simply sent at the next run (it is never skipped),
// using a message that fits the time of day when it is actually sent.
function funMessages(log, hm, name, lastPick) {
  log.targets = log.targets || {};
  log.picks = log.picks || {};
  log.slots = log.slots || [];
  lastPick = lastPick || {};
  const n = log.nu || 0;
  if (n >= SLOTS.length) return [];
  const key = 's' + n;
  if (!log.targets[key]) log.targets[key] = pickTime(SLOTS[n]);
  if (hm < log.targets[key] || hm > LATEST) return [];
  if (log.last && mins(hm) - mins(log.last) < MIN_GAP) return [];
  let pi = 0;
  SLOTS.forEach((sl, k) => { if (hm >= sl.from) pi = k; });
  const pool = SLOTS[pi].msgs, pk = 's' + pi;
  let i;
  do { i = Math.floor(Math.random() * pool.length); } while (pool.length > 1 && i === lastPick[pk]);
  const f = pool[i];
  log.nu = n + 1; log.last = hm; log.picks[pk] = i; log.slots.push(SLOTS[pi].from);
  return [{ type: 'nu', title: f[0].replace(/\{name\}/g, name), body: f[1].replace(/\{name\}/g, name) }];
}
function planMessages(a, u, log, date, hm) {
  if (log.ns >= 1 || hm < '10:00' || hm > '20:00') return { msgs: [], extra: {} };
  const n = (a.items || []).filter(i => i.st === 'in').length;
  if (a.plan === 'trial' && a.trialStart && days(date, a.trialStart) === 11) {
    log.ns++;
    return { msgs: [{ type: 'ns', title: 'Your free trial ends in 3 days', body: 'Keep unlimited items and your savings tracker. Choose a plan in Profile.' }], extra: {} };
  }
  if ((!a.plan || a.plan === 'free') && n >= 8 && (!u.lastFull || days(date, u.lastFull) >= 7)) {
    log.ns++;
    return { msgs: [{ type: 'ns', title: 'Your free fridge list is full', body: 'You’ve used 8 of 8 free items. Upgrade to add more.' }], extra: { lastFull: date } };
  }
  return { msgs: [], extra: {} };
}
async function send(tokens, m) {
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    data: { title: m.title, body: m.body, type: m.type, url: './index.html' },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } },
    android: { priority: 'high' }
  });
  console.log(`  "${m.title}": ${res.successCount} accepted by Firebase, ${res.failureCount} failed`);
  const bad = [];
  res.responses.forEach((r, i) => {
    if (!r.success && r.error) {
      console.log(`  Failure: ${r.error.code} - ${r.error.message}`);
      if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(r.error.code)) bad.push(tokens[i]);
    }
  });
  return { bad, ok: res.successCount };
}
async function main() {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  const users = await db.collection('users').get();
  let sent = 0;
  for (const doc of users.docs) {
    const u = doc.data(), tokens = u.fcmTokens || [];
    if (!tokens.length) continue;
    const a = u.app || {};
    const { date, hm } = localParts(u.tz || 'Asia/Kuala_Lumpur', new Date());
    const log = u.pushLog && u.pushLog.date === date ? u.pushLog : { date, exp: [], nu: 0, ns: 0, slots: [], targets: {}, picks: {} };
    log.slots = log.slots || [];
    let msgs = [], extra = {};
    if (FORCE) {
      msgs = [{ type: 'ns', title: 'FridgeWise test', body: 'Push notifications are working. 🎉' }];
    } else {
      const p = planMessages(a, u, log, date, hm);
      msgs = [...expiryMessages(a, log, date, hm), ...funMessages(log, hm, a.dname || 'there', u.lastPick), ...p.msgs];
      extra = { ...p.extra, lastPick: { ...(u.lastPick || {}), ...(log.picks || {}) } };
    }
    const dead = new Set();
    for (const m of msgs) {
      const r = await send(tokens, m);
      r.bad.forEach(t => dead.add(t));
      sent += r.ok;
    }
    const upd = { ...extra };
    if (!FORCE) upd.pushLog = log;
    if (dead.size) upd.fcmTokens = admin.firestore.FieldValue.arrayRemove(...dead);
    if (Object.keys(upd).length) await doc.ref.set(upd, { merge: true });
  }
  console.log(`Done. Users checked: ${users.size}. Notifications sent: ${sent}.`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { localParts, days, expiryMessages, funMessages, planMessages };
