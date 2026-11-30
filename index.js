// FridgeWise notifier: reads each user's data from Firestore and sends push notifications.
// Runs every 15 minutes from GitHub Actions (see .github/workflows/notify.yml).
const admin = require('firebase-admin');

const FORCE = process.env.FORCE === '1';
const FUN = [
  ['Hi {name}! Your fridge is calling 🧊', 'Open me, open me, what’s inside? Come take a peek, it’s quick, no need to hide!'],
  ['Leftovers say hi 🍛', 'Eat me today, don’t let me go, your wallet will say thank you so!'],
  ['Veggies feeling wilty? 🥬', 'Cook me tonight, make it right, no waste in sight!'],
  ['Sunday fridge check, 2 mins only 😎', 'Scan, tap, done. Save some RM, then relax and chill.'],
  ['Hai {name}! Peti sejuk panggil you 🧊', 'Jom check, jangan lambat, nanti basi tak sempat!'],
  ['Nak pergi pasar? 🛒', 'Tengok list dulu, jangan beli dua kali, duit jimat hati happy!'],
  ['Lauk semalam rindu you 🍛', 'Makan sebelum basi, perut kenyang, poket pun happy!'],
  ['Sayur dah layu? 🥬', 'Masak hari ni sebelum terlambat, jangan tunggu esok, nanti merajuk!']
];
const WINDOWS = [['12:30', '15:00'], ['19:00', '21:30']];   // local time windows for the 2 fun nudges a day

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
function funMessages(log, hm, name) {
  const out = [];
  for (const [from, to] of WINDOWS) {
    if (hm >= from && hm <= to && !log.slots.includes(from) && log.nu < 2) {
      const f = FUN[Math.floor(Math.random() * FUN.length)];
      out.push({ type: 'nu', title: f[0].replace(/\{name\}/g, name), body: f[1].replace(/\{name\}/g, name) });
      log.slots.push(from); log.nu++;
    }
  }
  return out;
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
    const log = u.pushLog && u.pushLog.date === date ? u.pushLog : { date, exp: [], nu: 0, ns: 0, slots: [] };
    log.slots = log.slots || [];
    let msgs = [], extra = {};
    if (FORCE) {
      msgs = [{ type: 'ns', title: 'FridgeWise test', body: 'Push notifications are working. 🎉' }];
    } else {
      const p = planMessages(a, u, log, date, hm);
      msgs = [...expiryMessages(a, log, date, hm), ...funMessages(log, hm, a.dname || 'there'), ...p.msgs];
      extra = p.extra;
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
