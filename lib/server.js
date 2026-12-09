/**
 * KEUANGAN KELUARGA - Logika backend (port dari Code.gs, database: Supabase/PostgreSQL).
 * Dipanggil lewat api/rpc.js. Nama fungsi & parameternya sama dengan versi Apps Script.
 */
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { sendMail } from './mail.js';

export const APP = {
  TITLE: 'Keuangan Keluarga',
  TZ: 'Asia/Jakarta',
  JENIS: ['Pemasukan', 'Pengeluaran', 'Transfer'],
  DOMPET: ['Tunai', 'Rek. Operasional', 'Rek. Pribadi', 'E-Wallet', 'Kartu Kredit', 'Tabungan'],
  KATEGORI: {
    Pemasukan: ['Gaji', 'Bonus', 'Usaha', 'Investasi', 'Hadiah', 'Lainnya'],
    Pengeluaran: ['Rumah', 'Makanan', 'Transportasi', 'Kewajiban', 'Pribadi', 'Anak', 'Kesehatan', 'Sosial', 'Langganan', 'Tabungan'],
    Transfer: ['Antar Dompet']
  },
  ROLES: ['Admin', 'Viewer'],
  JENIS_TAGIHAN: ['Cicilan', 'Tagihan Rutin', 'Langganan'],
  SIKLUS: ['Bulanan', 'Tahunan'],
  METODE_BUNGA: ['Flat', 'Efektif'],
  REMIND_DAYS: { Bulanan: 3, Tahunan: 30 },
  BUNGA_KE: ['Tabungan', 'Deposito']
};

const TIPE = { DOMPET: 'Dompet', OUT: 'Kategori Pengeluaran', IN: 'Kategori Pemasukan' };
const DOMPET_TERKUNCI = ['Tabungan', 'Kartu Kredit'];

/* ============================ KONEKSI & UTIL ============================ */

let _db = null;
export function db() {
  if (!_db) {
    const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) throw new Error('Konfigurasi server belum lengkap (SUPABASE_URL / SUPABASE_SECRET_KEY).');
    _db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return _db;
}

function ok(res) {
  if (res.error) throw new Error(res.error.message || 'Kesalahan database.');
  return res.data;
}

/** Ambil semua baris (PostgREST membatasi 1000 baris per permintaan). build(from, to) -> query. */
async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = ok(await build(from, from + 999));
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

function newId(prefix) {
  return prefix + '-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

const normEmail = e => String(e || '').trim().toLowerCase();
const safeText = (s, max) => String(s || '').trim().slice(0, max || 200);

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: APP.TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function kasLabel(nama) {
  const m = String(nama || '').match(/^Kas Pribadi - (.+)$/);
  return m ? 'Dompet ' + m[1].trim().split(/\s+/)[0] : nama;
}

/* ============================ KEAMANAN ============================ */

function secret() {
  const s = process.env.APP_SECRET;
  if (!s || s.length < 16) throw new Error('APP_SECRET belum diatur di server.');
  return s;
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
}

function verifyPin(pin, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  const expected = Buffer.from(parts[1], 'hex');
  const actual = crypto.scryptSync(pin, parts[0], 32);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/** Token stateless: User_ID + HMAC-SHA256(User_ID, APP_SECRET). */
function makeToken(userId) {
  return userId + '.' + crypto.createHmac('sha256', secret()).update(userId).digest('base64url');
}

async function auth(token) {
  token = String(token || '');
  const userId = token.split('.')[0];
  if (!userId) throw new Error('Sesi tidak valid. Silakan masuk kembali.');
  const a = Buffer.from(makeToken(userId));
  const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Sesi tidak valid. Silakan masuk kembali.');
  const user = ok(await db().from('users').select('user_id,email,nama').eq('user_id', userId).maybeSingle());
  if (!user) throw new Error('Akun tidak ditemukan.');
  return user;
}

async function roleOf(userId, kasId) {
  const a = ok(await db().from('akses').select('role').eq('kas_id', String(kasId || '')).eq('user_id', userId).maybeSingle());
  return a ? a.role : null;
}

async function requireRole(userId, kasId, adminOnly) {
  const role = await roleOf(userId, kasId);
  if (!role) throw new Error('Anda tidak memiliki akses ke buku kas ini.');
  if (adminOnly && role !== 'Admin') throw new Error('Hanya Admin yang dapat melakukan aksi ini.');
  return role;
}

async function listKas(userId) {
  const rows = ok(await db().from('akses').select('role, buku_kas(kas_id, nama_buku)').eq('user_id', userId).order('created_at'));
  return rows.filter(a => a.buku_kas).map(a => ({ id: a.buku_kas.kas_id, nama: kasLabel(a.buku_kas.nama_buku), role: a.role }));
}

/* ============================ AUTENTIKASI ============================ */

async function apiSignUp(nama, email, pin) {
  nama = String(nama || '').trim();
  email = normEmail(email);
  pin = String(pin || '');
  if (nama.length < 2) throw new Error('Nama minimal 2 karakter.');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Format email tidak valid.');
  if (pin.length < 4) throw new Error('PIN/Password minimal 4 karakter.');
  const exist = ok(await db().from('users').select('user_id').eq('email', email).maybeSingle());
  if (exist) throw new Error('Email sudah terdaftar.');
  const userId = newId('USR'), kasId = newId('KAS');
  const ins = await db().from('users').insert({ user_id: userId, email, nama: safeText(nama, 60), pin_hash: hashPin(pin) });
  if (ins.error) throw new Error(ins.error.code === '23505' ? 'Email sudah terdaftar.' : ins.error.message);
  ok(await db().from('buku_kas').insert({ kas_id: kasId, nama_buku: safeText('Dompet ' + nama.split(/\s+/)[0], 80), pembuat_id: userId }));
  ok(await db().from('akses').insert({ kas_id: kasId, user_id: userId, role: 'Admin' }));
  return { token: makeToken(userId) };
}

async function apiLogin(email, pin) {
  email = normEmail(email);
  const user = ok(await db().from('users').select('user_id,pin_hash').eq('email', email).maybeSingle());
  if (!user || !verifyPin(String(pin || ''), user.pin_hash)) throw new Error('Email atau PIN salah.');
  return { token: makeToken(user.user_id) };
}

async function apiBootstrap(token) {
  const user = await auth(token);
  return {
    user: { id: user.user_id, nama: user.nama, email: user.email },
    kasList: await listKas(user.user_id),
    config: { jenis: APP.JENIS, roles: APP.ROLES, jenisTagihan: APP.JENIS_TAGIHAN, siklus: APP.SIKLUS, metodeBunga: APP.METODE_BUNGA, bungaKe: APP.BUNGA_KE, kategoriTransfer: APP.KATEGORI.Transfer, lokasiAuto: !!String(process.env.GOOGLE_PLACES_API_KEY || '').trim() }
  };
}

/* ============================ RESET PIN LEWAT EMAIL ============================ */

const RESET_TTL_MIN = 30;
const RESET_MAX_PER_HOUR = 5;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

function appUrl() {
  let u = String(process.env.APP_URL || '').trim();
  if (!u && process.env.VERCEL_PROJECT_PRODUCTION_URL) u = 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL;
  u = u.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(u)) throw new Error('APP_URL belum diatur di server.');
  return u;
}

/** Selalu menjawab sama, baik email terdaftar maupun tidak, agar daftar akun tidak bisa ditebak. */
async function apiRequestReset(email) {
  email = normEmail(email);
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Format email tidak valid.');
  if (!process.env.RESEND_API_KEY) throw new Error('Reset lewat email belum aktif. Minta Admin buku kas Anda membuat PIN sementara untuk Anda.');
  const base = appUrl();
  const reply = { sent: true };
  const user = ok(await db().from('users').select('user_id,nama,email').eq('email', email).maybeSingle());
  if (!user) return reply;
  const since = new Date(Date.now() - 3600e3).toISOString();
  const recent = await db().from('password_reset').select('token_hash', { count: 'exact', head: true }).eq('user_id', user.user_id).gte('created_at', since);
  if (recent.error) throw new Error(recent.error.message);
  if ((recent.count || 0) >= RESET_MAX_PER_HOUR) return reply;
  const token = crypto.randomBytes(32).toString('base64url');
  ok(await db().from('password_reset').insert({
    token_hash: sha256(token), user_id: user.user_id, expires_at: new Date(Date.now() + RESET_TTL_MIN * 60e3).toISOString()
  }));
  try {
    await sendMail(user.email, 'Reset PIN - ' + APP.TITLE,
      'Halo ' + user.nama + ',\n\nKami menerima permintaan untuk membuat PIN/Password baru bagi akun Anda.\n' +
      'Buka tautan berikut (berlaku ' + RESET_TTL_MIN + ' menit, hanya bisa dipakai sekali):\n\n' + base + '/#reset=' + token + '\n\n' +
      'Jika Anda tidak meminta ini, abaikan email ini. PIN Anda tidak akan berubah.');
  } catch (e) {
    console.error('Gagal mengirim email reset:', e && e.message);
  }
  return reply;
}

async function apiResetPin(token, pin) {
  pin = String(pin || '');
  if (pin.length < 4) throw new Error('PIN/Password minimal 4 karakter.');
  const bad = 'Tautan reset tidak valid atau sudah kedaluwarsa. Minta tautan baru.';
  const hash = sha256(String(token || ''));
  const row = ok(await db().from('password_reset').select('user_id,expires_at,used_at').eq('token_hash', hash).maybeSingle());
  if (!row || row.used_at || new Date(row.expires_at) < new Date()) throw new Error(bad);
  const now = new Date().toISOString();
  const claimed = ok(await db().from('password_reset').update({ used_at: now }).eq('token_hash', hash).is('used_at', null).select('token_hash'));
  if (!claimed.length) throw new Error(bad);
  ok(await db().from('users').update({ pin_hash: hashPin(pin) }).eq('user_id', row.user_id));
  ok(await db().from('password_reset').update({ used_at: now }).eq('user_id', row.user_id).is('used_at', null));
  return { reset: true };
}

/* ============================ RESET PIN OLEH ADMIN & UBAH PIN ============================ */

async function checkOwnPin(userId, pin) {
  const row = ok(await db().from('users').select('pin_hash').eq('user_id', userId).maybeSingle());
  if (!row || !verifyPin(String(pin || ''), row.pin_hash)) throw new Error('PIN Anda salah.');
}

/**
 * Admin membuat PIN sementara (6 digit, tampil sekali) untuk anggota buku kas ini.
 * Syarat: PIN Admin sendiri dikonfirmasi; bukan akun sendiri; bukan pemilik (pembuat) buku kas.
 */
async function apiResetMemberPin(token, kasId, email, adminPin) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  await checkOwnPin(user.user_id, adminPin);
  const target = ok(await db().from('users').select('user_id,nama').eq('email', normEmail(email)).maybeSingle());
  const member = target && ok(await db().from('akses').select('user_id').eq('kas_id', kasId).eq('user_id', target.user_id).maybeSingle());
  if (!member) throw new Error('Anggota tidak ditemukan di buku kas ini.');
  if (target.user_id === user.user_id) throw new Error('Untuk akun Anda sendiri, gunakan menu Ubah PIN.');
  const kas = ok(await db().from('buku_kas').select('pembuat_id').eq('kas_id', kasId).maybeSingle());
  if (kas && kas.pembuat_id === target.user_id) throw new Error('PIN pemilik buku kas tidak dapat direset oleh anggota lain.');
  const pin = String(crypto.randomInt(100000, 1000000));
  ok(await db().from('users').update({ pin_hash: hashPin(pin) }).eq('user_id', target.user_id));
  return { nama: target.nama, pin };
}

async function apiChangePin(token, lama, baru) {
  const user = await auth(token);
  await checkOwnPin(user.user_id, lama);
  baru = String(baru || '');
  if (baru.length < 4) throw new Error('PIN/Password baru minimal 4 karakter.');
  ok(await db().from('users').update({ pin_hash: hashPin(baru) }).eq('user_id', user.user_id));
  return { changed: true };
}

/* ============================ BUKU KAS & KOLABORATOR ============================ */

async function apiCreateKas(token, nama) {
  const user = await auth(token);
  nama = String(nama || '').trim();
  if (nama.length < 2) throw new Error('Nama buku kas minimal 2 karakter.');
  const kasId = newId('KAS');
  ok(await db().from('buku_kas').insert({ kas_id: kasId, nama_buku: safeText(nama, 80), pembuat_id: user.user_id }));
  ok(await db().from('akses').insert({ kas_id: kasId, user_id: user.user_id, role: 'Admin' }));
  return { newId: kasId, kasList: await listKas(user.user_id) };
}

async function apiAddCollaborator(token, kasId, email, role) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  email = normEmail(email);
  role = APP.ROLES.indexOf(role) >= 0 ? role : 'Viewer';
  const target = ok(await db().from('users').select('user_id,nama').eq('email', email).maybeSingle());
  if (!target) throw new Error('Email belum terdaftar. Minta yang bersangkutan Sign Up dulu.');
  const has = ok(await db().from('akses').select('user_id').eq('kas_id', kasId).eq('user_id', target.user_id).maybeSingle());
  if (has) throw new Error(target.nama + ' sudah memiliki akses ke buku kas ini.');
  ok(await db().from('akses').insert({ kas_id: kasId, user_id: target.user_id, role }));
  return { nama: target.nama, role };
}

/* ============================ PENGATURAN DOMPET & KATEGORI ============================ */

async function settingRows(kasId) {
  const read = async () => ok(await db().from('pengaturan').select('id,tipe,nama,status,terkunci').eq('kas_id', kasId).order('id'));
  let rows = await read();
  if (!rows.length) {
    const seed = [];
    APP.DOMPET.forEach(n => seed.push({ kas_id: kasId, tipe: TIPE.DOMPET, nama: n, status: 'Aktif', terkunci: DOMPET_TERKUNCI.indexOf(n) >= 0 }));
    APP.KATEGORI.Pengeluaran.forEach(n => seed.push({ kas_id: kasId, tipe: TIPE.OUT, nama: n, status: 'Aktif', terkunci: false }));
    APP.KATEGORI.Pemasukan.forEach(n => seed.push({ kas_id: kasId, tipe: TIPE.IN, nama: n, status: 'Aktif', terkunci: false }));
    ok(await db().from('pengaturan').upsert(seed, { onConflict: 'kas_id,tipe,nama', ignoreDuplicates: true }));
    rows = await read();
  }
  return rows;
}

async function settingNames(kasId, tipe) {
  return (await settingRows(kasId)).filter(r => r.tipe === tipe).map(r => r.nama);
}

async function kategoriNames(kasId, jenis) {
  if (jenis === 'Transfer') return APP.KATEGORI.Transfer;
  return settingNames(kasId, jenis === 'Pemasukan' ? TIPE.IN : TIPE.OUT);
}

async function fetchTransaksi(kasId) {
  return fetchAll((a, b) => db().from('transaksi').select('*').eq('kas_id', kasId)
    .order('tanggal', { ascending: false }).order('created_at', { ascending: false }).order('id_transaksi').range(a, b));
}

async function settingUsage(kasId, trxRows) {
  const u = {};
  const add = (tipe, nama) => { if (nama === '' || nama == null) return; const k = tipe + '|' + nama; u[k] = (u[k] || 0) + 1; };
  (trxRows || await fetchTransaksi(kasId)).forEach(r => {
    if (r.jenis === 'Transfer') String(r.dompet).split(' → ').forEach(p => add(TIPE.DOMPET, p));
    else add(TIPE.DOMPET, r.dompet);
    if (r.jenis === 'Pengeluaran') add(TIPE.OUT, r.kategori);
    if (r.jenis === 'Pemasukan') add(TIPE.IN, r.kategori);
  });
  ok(await db().from('saldo_awal').select('dompet,saldo_awal').eq('kas_id', kasId)).forEach(s => { if (Number(s.saldo_awal)) add(TIPE.DOMPET, s.dompet); });
  ok(await db().from('tagihan').select('dompet,kategori').eq('kas_id', kasId)).forEach(t => { add(TIPE.DOMPET, t.dompet); add(TIPE.OUT, t.kategori || 'Kewajiban'); });
  return u;
}

async function settingsData(kasId, trxRows) {
  const [rows, usage] = await Promise.all([settingRows(kasId), settingUsage(kasId, trxRows)]);
  const pick = tipe => rows.filter(r => r.tipe === tipe).map(r => ({
    nama: r.nama, sembunyi: r.status === 'Sembunyi', terkunci: r.terkunci, dipakai: usage[tipe + '|' + r.nama] || 0
  }));
  return { dompet: pick(TIPE.DOMPET), kategoriOut: pick(TIPE.OUT), kategoriIn: pick(TIPE.IN) };
}

function cleanSettingName(nama) {
  nama = String(nama || '').trim().replace(/\s+/g, ' ');
  if (nama.length < 1 || nama.length > 30) throw new Error('Nama harus 1-30 karakter.');
  if (nama.indexOf('→') >= 0) throw new Error('Nama tidak boleh memuat tanda →.');
  return nama;
}

function checkTipe(tipe) {
  if (!Object.keys(TIPE).some(k => TIPE[k] === tipe)) throw new Error('Jenis pengaturan tidak valid.');
}

function findSetting(rows, tipe, nama) {
  const r = rows.find(x => x.tipe === tipe && x.nama === nama);
  if (!r) throw new Error('Item tidak ditemukan.');
  return r;
}

async function apiAddSetting(token, kasId, tipe, nama) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  checkTipe(tipe);
  nama = cleanSettingName(nama);
  const rows = await settingRows(kasId);
  if (rows.some(r => r.tipe === tipe && r.nama.toLowerCase() === nama.toLowerCase())) throw new Error('"' + nama + '" sudah ada.');
  ok(await db().from('pengaturan').insert({ kas_id: kasId, tipe, nama, status: 'Aktif', terkunci: false }));
  return { nama };
}

/** Ganti nama + perbarui semua data yang memakainya (transaksi, saldo awal, tagihan) di buku kas ini. */
async function apiRenameSetting(token, kasId, tipe, lama, baru) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  checkTipe(tipe);
  baru = cleanSettingName(baru);
  const rows = await settingRows(kasId);
  const item = findSetting(rows, tipe, lama);
  if (baru === lama) return { nama: baru, diperbarui: 0 };
  if (rows.some(r => r.tipe === tipe && r.nama !== lama && r.nama.toLowerCase() === baru.toLowerCase())) throw new Error('"' + baru + '" sudah ada.');
  let n = 0;
  const cnt = res => ok(res).length;
  if (tipe === TIPE.DOMPET) {
    n += cnt(await db().from('transaksi').update({ dompet: baru }).eq('kas_id', kasId).neq('jenis', 'Transfer').eq('dompet', lama).select('kas_id'));
    const tf = ok(await db().from('transaksi').select('id_transaksi,dompet').eq('kas_id', kasId).eq('jenis', 'Transfer').like('dompet', '%→%'));
    for (const r of tf) {
      const parts = String(r.dompet).split(' → ');
      if (parts.indexOf(lama) < 0) continue;
      const nv = parts.map(p => (p === lama ? baru : p)).join(' → ');
      ok(await db().from('transaksi').update({ dompet: nv }).eq('id_transaksi', r.id_transaksi));
      n++;
    }
    n += cnt(await db().from('saldo_awal').update({ dompet: baru }).eq('kas_id', kasId).eq('dompet', lama).select('kas_id'));
    n += cnt(await db().from('tagihan').update({ dompet: baru }).eq('kas_id', kasId).eq('dompet', lama).select('kas_id'));
  } else if (tipe === TIPE.OUT) {
    n += cnt(await db().from('transaksi').update({ kategori: baru }).eq('kas_id', kasId).eq('jenis', 'Pengeluaran').eq('kategori', lama).select('kas_id'));
    n += cnt(await db().from('tagihan').update({ kategori: baru }).eq('kas_id', kasId).eq('kategori', lama).select('kas_id'));
  } else {
    n += cnt(await db().from('transaksi').update({ kategori: baru }).eq('kas_id', kasId).eq('jenis', 'Pemasukan').eq('kategori', lama).select('kas_id'));
  }
  ok(await db().from('pengaturan').update({ nama: baru }).eq('id', item.id));
  return { nama: baru, diperbarui: n };
}

async function apiSetSettingHidden(token, kasId, tipe, nama, sembunyi) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  checkTipe(tipe);
  const rows = await settingRows(kasId);
  const item = findSetting(rows, tipe, nama);
  if (sembunyi) {
    if (item.terkunci) throw new Error('"' + nama + '" adalah item bawaan dan tidak bisa disembunyikan.');
    if (rows.filter(r => r.tipe === tipe && r.status === 'Aktif' && r.nama !== nama).length < 1) throw new Error('Minimal harus ada satu item aktif.');
  }
  ok(await db().from('pengaturan').update({ status: sembunyi ? 'Sembunyi' : 'Aktif' }).eq('id', item.id));
  return { nama, sembunyi: !!sembunyi };
}

async function apiDeleteSetting(token, kasId, tipe, nama) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  checkTipe(tipe);
  const rows = await settingRows(kasId);
  const item = findSetting(rows, tipe, nama);
  if (item.terkunci) throw new Error('"' + nama + '" adalah item bawaan dan tidak bisa dihapus (boleh diganti nama).');
  if ((await settingUsage(kasId))[tipe + '|' + nama]) throw new Error('"' + nama + '" sudah dipakai. Sembunyikan saja agar data lama tetap utuh.');
  if (rows.filter(r => r.tipe === tipe && r.nama !== nama && r.status === 'Aktif').length < 1) throw new Error('Minimal harus ada satu item aktif.');
  ok(await db().from('pengaturan').delete().eq('id', item.id));
  return { deleted: nama };
}

/* ============================ TRANSAKSI ============================ */

/** Rincian belanja (opsional). Mengembalikan objek bersih atau null. Tidak berlaku untuk Transfer. */
function cleanRincian(r, jenis) {
  if (!r || jenis === 'Transfer' || !Array.isArray(r.items) || !r.items.length) return null;
  if (r.items.length > 100) throw new Error('Maksimal 100 barang per transaksi.');
  const items = r.items.map((it, i) => {
    it = it || {};
    const nama = safeText(it.nama, 100);
    if (!nama) throw new Error('Nama barang #' + (i + 1) + ' wajib diisi.');
    const harga = Math.round(Number(it.harga));
    const qty = Math.round(Number(it.qty) * 1000) / 1000;
    const diskon = Math.round(Number(it.diskon) || 0);
    if (!(harga >= 0 && harga <= 1e12)) throw new Error('Harga "' + nama + '" tidak valid.');
    if (!(qty > 0 && qty <= 1e6)) throw new Error('Qty "' + nama + '" harus lebih dari 0.');
    if (!(diskon >= 0)) throw new Error('Diskon "' + nama + '" tidak valid.');
    if (diskon > Math.round(harga * qty)) throw new Error('Diskon "' + nama + '" melebihi harga barang.');
    return { nama, harga, qty, diskon };
  });
  const pj = r.pajak || {};
  const pajak = Math.round(Number(pj.nominal) || 0);
  if (!(pajak >= 0 && pajak <= 1e12)) throw new Error('Pajak tidak valid.');
  return { items, pajak: { nominal: pajak, termasuk: pj.termasuk !== false } };
}

/** Total = jumlah (harga x qty - diskon) + pajak bila pajak ditambahkan (bukan sudah termasuk harga). */
function rincianTotal(r) {
  const sub = r.items.reduce((s, it) => s + Math.round(it.harga * it.qty) - it.diskon, 0);
  return sub + (r.pajak.termasuk ? 0 : r.pajak.nominal);
}

async function trxFields(kasId, t) {
  t = t || {};
  if (APP.JENIS.indexOf(t.jenis) < 0) throw new Error('Jenis transaksi tidak valid.');
  if (!validDate(t.tanggal)) throw new Error('Tanggal tidak valid.');
  const dompetList = await settingNames(kasId, TIPE.DOMPET);
  if (dompetList.indexOf(t.dompet) < 0) throw new Error('Dompet tidak valid.');
  if ((await kategoriNames(kasId, t.jenis)).indexOf(t.kategori) < 0) throw new Error('Kategori tidak valid.');
  const nama = String(t.nama || '').trim();
  if (!nama) throw new Error('Nama transaksi wajib diisi.');
  const rincian = cleanRincian(t.rincian, t.jenis);
  // Jika ada rincian, nominal dihitung server dari rincian (sumber kebenaran tunggal).
  const nominal = rincian ? rincianTotal(rincian) : Math.round(Number(t.nominal));
  if (!(nominal > 0)) throw new Error('Nominal harus lebih dari 0.');
  let dompet = t.dompet;
  if (t.jenis === 'Transfer') {
    if (dompetList.indexOf(t.dompetTujuan) < 0 || t.dompetTujuan === t.dompet) throw new Error('Dompet tujuan harus berbeda dari dompet asal.');
    dompet = t.dompet + ' → ' + t.dompetTujuan;
  }
  // Lokasi opsional (tidak berlaku untuk Transfer). place_id hanya disimpan bila bentuknya valid dan lokasi terisi.
  const lokasi = t.jenis === 'Transfer' ? '' : safeText(t.lokasi, 200);
  const placeId = lokasi && /^[A-Za-z0-9_-]{10,200}$/.test(String(t.lokasiId || '')) ? String(t.lokasiId) : null;
  return { tanggal: t.tanggal, jenis: t.jenis, dompet, nama_transaksi: safeText(nama, 100), kategori: t.kategori, nominal, keterangan: safeText(t.keterangan, 500), lokasi, lokasi_place_id: placeId, rincian };
}

async function apiAddTransaction(token, kasId, t) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = await trxFields(kasId, t);
  const id = newId('TRX');
  ok(await db().from('transaksi').insert({ id_transaksi: id, ...f, user_id: user.user_id, kas_id: kasId }));
  return { id };
}

async function apiUpdateTransaction(token, kasId, trxId, t) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = await trxFields(kasId, t);
  const res = ok(await db().from('transaksi').update(f).eq('id_transaksi', String(trxId)).eq('kas_id', kasId).select('id_transaksi'));
  if (!res.length) throw new Error('Transaksi tidak ditemukan.');
  return { updated: trxId };
}

async function apiDeleteTransaction(token, kasId, trxId) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const res = ok(await db().from('transaksi').delete().eq('id_transaksi', String(trxId)).eq('kas_id', kasId).select('id_transaksi'));
  if (!res.length) throw new Error('Transaksi tidak ditemukan.');
  return { deleted: trxId };
}

/* ============================ DAFTAR BELANJA ============================ */

/** Pesan ramah bila tabel daftar_belanja belum dibuat di Supabase. */
function okBelanja(res) {
  if (res.error && /daftar_belanja/i.test(res.error.message || '') && /(schema cache|does not exist|relation)/i.test(res.error.message || '')) {
    throw new Error('Tabel daftar_belanja belum dibuat. Jalankan supabase/daftar_belanja.sql di Supabase SQL Editor.');
  }
  return ok(res);
}

/** Validasi daftar belanja. Total dihitung server dari item (harga satuan x jumlah); harga boleh 0 (belum diketahui). */
function cleanBelanja(b) {
  b = b || {};
  const judul = safeText(b.judul, 100);
  if (!judul) throw new Error('Judul daftar belanja wajib diisi.');
  const lokasi = safeText(b.lokasi, 100);
  if (!Array.isArray(b.items) || !b.items.length) throw new Error('Tambahkan minimal satu item belanja.');
  if (b.items.length > 100) throw new Error('Maksimal 100 item per daftar belanja.');
  const items = b.items.map((it, i) => {
    it = it || {};
    const nama = safeText(it.nama, 100);
    if (!nama) throw new Error('Nama item #' + (i + 1) + ' wajib diisi.');
    const qty = Math.round(Number(it.qty) * 1000) / 1000;
    const harga = Math.round(Number(it.harga) || 0);
    if (!(qty > 0 && qty <= 1e6)) throw new Error('Jumlah "' + nama + '" harus lebih dari 0.');
    if (!(harga >= 0 && harga <= 1e12)) throw new Error('Harga "' + nama + '" tidak valid.');
    return { nama, qty, harga };
  });
  const total = items.reduce((s, it) => s + Math.round(it.harga * it.qty), 0);
  return { judul, lokasi, items, total };
}

function belanjaOut(r) {
  return {
    id: r.belanja_id, judul: r.judul, lokasi: r.lokasi || '',
    items: Array.isArray(r.items) ? r.items : [], total: Number(r.total) || 0,
    dibeli: r.status === 'Dibeli', idTransaksi: r.id_transaksi || '',
    tanggalBeli: r.tanggal_beli ? String(r.tanggal_beli).slice(0, 10) : '',
    dibuat: r.created_at ? new Intl.DateTimeFormat('en-CA', { timeZone: APP.TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(r.created_at)) : ''
  };
}

async function apiGetBelanja(token, kasId) {
  const user = await auth(token);
  const role = await requireRole(user.user_id, kasId, false);
  const rows = await fetchAll((a, b) => db().from('daftar_belanja').select('*').eq('kas_id', kasId)
    .order('created_at', { ascending: false }).order('belanja_id').range(a, b).then(r => (r.error ? okBelanja(r) : r)));
  return { role, list: rows.map(belanjaOut) };
}

async function apiSaveBelanja(token, kasId, b) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = cleanBelanja(b);
  const id = newId('BLJ');
  okBelanja(await db().from('daftar_belanja').insert({ belanja_id: id, kas_id: kasId, user_id: user.user_id, judul: f.judul, lokasi: f.lokasi, items: f.items, total: f.total }));
  return { id };
}

/** Daftar yang sudah dikonversi ke transaksi dikunci: ubah lewat transaksinya agar saldo tetap sinkron. */
async function apiUpdateBelanja(token, kasId, id, b) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = cleanBelanja(b);
  const row = okBelanja(await db().from('daftar_belanja').select('belanja_id,status').eq('belanja_id', String(id)).eq('kas_id', kasId).maybeSingle());
  if (!row) throw new Error('Daftar belanja tidak ditemukan.');
  if (row.status === 'Dibeli') throw new Error('Daftar belanja ini sudah dijadikan transaksi. Ubah lewat transaksinya.');
  okBelanja(await db().from('daftar_belanja').update({ judul: f.judul, lokasi: f.lokasi, items: f.items, total: f.total, updated_at: new Date().toISOString() })
    .eq('belanja_id', String(id)).eq('kas_id', kasId).eq('status', 'Aktif'));
  return { updated: id };
}

/** Menghapus daftar tidak menghapus transaksi hasil konversinya. */
async function apiDeleteBelanja(token, kasId, id) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const res = okBelanja(await db().from('daftar_belanja').delete().eq('belanja_id', String(id)).eq('kas_id', kasId).select('belanja_id'));
  if (!res.length) throw new Error('Daftar belanja tidak ditemukan.');
  return { deleted: id };
}

/** Konversi ke transaksi Pengeluaran lengkap dengan rincian item. t = { tanggal, dompet, kategori, nama?, keterangan? } */
async function apiConvertBelanja(token, kasId, id, t) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  t = t || {};
  const row = okBelanja(await db().from('daftar_belanja').select('*').eq('belanja_id', String(id)).eq('kas_id', kasId).maybeSingle());
  if (!row) throw new Error('Daftar belanja tidak ditemukan.');
  if (row.status === 'Dibeli') throw new Error('Daftar belanja ini sudah dijadikan transaksi.');
  const f = await trxFields(kasId, {
    jenis: 'Pengeluaran', tanggal: t.tanggal, dompet: t.dompet, kategori: t.kategori,
    nama: String(t.nama || '').trim() || row.judul, keterangan: String(t.keterangan || '').trim(), lokasi: row.lokasi,
    rincian: { items: (Array.isArray(row.items) ? row.items : []).map(it => ({ nama: it.nama, harga: it.harga, qty: it.qty, diskon: 0 })), pajak: { nominal: 0, termasuk: true } }
  });
  // Klaim dulu (hanya berhasil jika masih Aktif) supaya tidak terkonversi dua kali bila diketuk bersamaan.
  const claimed = okBelanja(await db().from('daftar_belanja').update({ status: 'Dibeli', tanggal_beli: f.tanggal, updated_at: new Date().toISOString() })
    .eq('belanja_id', row.belanja_id).eq('kas_id', kasId).eq('status', 'Aktif').select('belanja_id'));
  if (!claimed.length) throw new Error('Daftar belanja ini sudah dijadikan transaksi.');
  const trxId = newId('TRX');
  const ins = await db().from('transaksi').insert({ id_transaksi: trxId, ...f, user_id: user.user_id, kas_id: kasId });
  if (ins.error) {
    await db().from('daftar_belanja').update({ status: 'Aktif', tanggal_beli: null }).eq('belanja_id', row.belanja_id); // batalkan klaim
    throw new Error(ins.error.message);
  }
  await db().from('daftar_belanja').update({ id_transaksi: trxId }).eq('belanja_id', row.belanja_id);
  return { id: trxId, nominal: f.nominal };
}

/* ============================ TAGIHAN & CICILAN ============================ */

function addMonth(ym, n) {
  const p = String(ym).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1 + n, 1));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2);
}

function dueDate(ym, day) {
  const p = ym.split('-');
  const last = new Date(Date.UTC(Number(p[0]), Number(p[1]), 0)).getUTCDate();
  return ym + '-' + ('0' + Math.min(day, last)).slice(-2);
}

function daysBetween(a, b) {
  const pa = a.split('-'), pb = b.split('-');
  return Math.round((Date.UTC(+pb[0], +pb[1] - 1, +pb[2]) - Date.UTC(+pa[0], +pa[1] - 1, +pa[2])) / 86400000);
}

async function tagihanList(kasId) {
  const today = todayStr();
  const rows = ok(await db().from('tagihan').select('*').eq('kas_id', kasId).order('created_at'));
  const counts = {};
  if (rows.length) {
    const pays = await fetchAll((a, b) => db().from('bayar_tagihan').select('tagihan_id').in('tagihan_id', rows.map(r => r.tagihan_id)).order('bayar_id').range(a, b));
    pays.forEach(p => { counts[p.tagihan_id] = (counts[p.tagihan_id] || 0) + 1; });
  }
  return rows.map(t => {
    const n = counts[t.tagihan_id] || 0;
    const tenor = Number(t.tenor_total) || 0;
    const nominal = Number(t.nominal) || 0;
    const terbayar = (Number(t.terbayar_awal) || 0) + n;
    const lunas = tenor > 0 && terbayar >= tenor;
    const siklus = t.siklus === 'Tahunan' ? 'Tahunan' : 'Bulanan';
    const step = siklus === 'Tahunan' ? 12 : 1;
    const periode = addMonth(t.mulai_bulan, n * step);
    const o = {
      id: t.tagihan_id, nama: t.nama, pemberi: t.pemberi, jenis: t.jenis, nominal,
      kategori: t.kategori || 'Kewajiban', siklus, berhenti: t.status === 'Berhenti',
      pokok: Number(t.pokok_cicilan) || 0, bunga: Number(t.bunga_persen) || 0, metode: t.metode_bunga || '',
      awal: Number(t.terbayar_awal) || 0, next: periode, rincian: t.rincian || null,
      hari: Number(t.hari_jatuh_tempo), tenor, terbayar, dompet: t.dompet, lunas,
      sisaTotal: tenor > 0 ? nominal * Math.max(0, tenor - terbayar) : 0
    };
    if (!lunas) {
      o.periode = periode;
      o.jatuhTempo = dueDate(o.periode, o.hari);
      o.selisihHari = daysBetween(today, o.jatuhTempo);
    }
    return o;
  }).sort((a, b) => (a.lunas - b.lunas) || (a.berhenti - b.berhenti) || String(a.jatuhTempo || '').localeCompare(String(b.jatuhTempo || '')));
}

/** Pesan ramah bila kolom rincian di tabel tagihan belum dibuat. */
function okTagihan(res) {
  const m = (res.error && res.error.message) || '';
  if (res.error && /rincian/i.test(m) && /(schema cache|does not exist|column)/i.test(m)) {
    throw new Error('Kolom rincian di tabel tagihan belum dibuat. Jalankan supabase/rincian_tagihan.sql di Supabase SQL Editor.');
  }
  return ok(res);
}

async function tagihanFields(kasId, t) {
  t = t || {};
  const nama = String(t.nama || '').trim();
  if (!nama) throw new Error('Nama wajib diisi.');
  if (APP.JENIS_TAGIHAN.indexOf(t.jenis) < 0) throw new Error('Jenis tidak valid.');
  // Jika ada rincian belanja, nominal dihitung server dari rincian (sama seperti transaksi).
  const rincian = cleanRincian(t.rincian, 'Pengeluaran');
  const nominal = rincian ? rincianTotal(rincian) : Math.round(Number(t.nominal));
  if (!(nominal > 0)) throw new Error('Nominal harus lebih dari 0.');
  const hari = Math.round(Number(t.hari));
  if (!(hari >= 1 && hari <= 31)) throw new Error('Tanggal jatuh tempo harus antara 1 dan 31.');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(t.mulai || '')) throw new Error('Bulan jatuh tempo berikutnya tidak valid.');
  if ((await settingNames(kasId, TIPE.DOMPET)).indexOf(t.dompet) < 0) throw new Error('Dompet tidak valid.');
  const katNames = await settingNames(kasId, TIPE.OUT);
  const defKat = t.jenis === 'Langganan' ? 'Langganan' : 'Kewajiban';
  const kategori = t.kategori || (katNames.indexOf(defKat) >= 0 ? defKat : katNames[0]);
  if (katNames.indexOf(kategori) < 0) throw new Error('Kategori tidak valid.');
  let siklus = APP.SIKLUS.indexOf(t.siklus) >= 0 ? t.siklus : 'Bulanan';
  let tenor = 0, awal = 0, pokok = 0, bunga = 0, metode = '';
  if (t.jenis === 'Cicilan') {
    siklus = 'Bulanan';
    tenor = Math.round(Number(t.tenor));
    awal = Math.round(Number(t.terbayarAwal)) || 0;
    if (!(tenor >= 1 && tenor <= 600)) throw new Error('Tenor cicilan tidak valid.');
    if (awal < 0 || awal >= tenor) throw new Error('Jumlah cicilan yang sudah dibayar harus kurang dari tenor.');
    pokok = Math.max(0, Math.round(Number(t.pokok)) || 0);
    bunga = Number(t.bunga) || 0;
    if (!(bunga >= 0 && bunga <= 100)) throw new Error('Bunga per tahun tidak valid (0-100).');
    metode = APP.METODE_BUNGA.indexOf(t.metode) >= 0 ? t.metode : 'Flat';
  }
  return { nama: safeText(nama, 80), pemberi: safeText(t.pemberi, 80), jenis: t.jenis, nominal, hari, tenor, awal, mulai: t.mulai, dompet: t.dompet, kategori, siklus, pokok, bunga, metode, rincian };
}

async function apiSaveTagihan(token, kasId, t) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = await tagihanFields(kasId, t);
  const id = newId('TGH');
  const row = {
    tagihan_id: id, kas_id: kasId, nama: f.nama, pemberi: f.pemberi, jenis: f.jenis, nominal: f.nominal, hari_jatuh_tempo: f.hari,
    tenor_total: f.tenor, terbayar_awal: f.awal, mulai_bulan: f.mulai, dompet: f.dompet, kategori: f.kategori, siklus: f.siklus,
    status: 'Aktif', pokok_cicilan: f.pokok, bunga_persen: f.bunga, metode_bunga: f.metode
  };
  if (f.rincian) row.rincian = f.rincian; // tanpa rincian: kolom tidak disentuh (tetap jalan walau SQL belum dijalankan)
  okTagihan(await db().from('tagihan').insert(row));
  return { id };
}

/** `mulai` dari form = jatuh tempo berikutnya; disimpan sebagai mulai_bulan dikurangi (pembayaran tercatat x langkah siklus). */
async function apiUpdateTagihan(token, kasId, id, t) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const f = await tagihanFields(kasId, t);
  const exist = ok(await db().from('tagihan').select('*').eq('tagihan_id', String(id)).eq('kas_id', kasId).maybeSingle());
  if (!exist) throw new Error('Tagihan tidak ditemukan.');
  const { count } = await db().from('bayar_tagihan').select('bayar_id', { count: 'exact', head: true }).eq('tagihan_id', id);
  const n = count || 0;
  const step = f.siklus === 'Tahunan' ? 12 : 1;
  const upd = {
    nama: f.nama, pemberi: f.pemberi, jenis: f.jenis, nominal: f.nominal, hari_jatuh_tempo: f.hari, tenor_total: f.tenor,
    terbayar_awal: f.awal, mulai_bulan: addMonth(f.mulai, -n * step), dompet: f.dompet, kategori: f.kategori, siklus: f.siklus,
    pokok_cicilan: f.pokok, bunga_persen: f.bunga, metode_bunga: f.metode
  };
  // Rincian ditulis (termasuk null untuk menghapus) bila kolomnya ada atau rincian baru diisi.
  if (f.rincian || Object.prototype.hasOwnProperty.call(exist, 'rincian')) upd.rincian = f.rincian;
  okTagihan(await db().from('tagihan').update(upd).eq('tagihan_id', id).eq('kas_id', kasId));
  return { updated: id };
}

async function apiSetStatusTagihan(token, kasId, id, berhenti) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const res = ok(await db().from('tagihan').update({ status: berhenti ? 'Berhenti' : 'Aktif' }).eq('tagihan_id', String(id)).eq('kas_id', kasId).select('tagihan_id'));
  if (!res.length) throw new Error('Tagihan tidak ditemukan.');
  return { id, berhenti: !!berhenti };
}

async function apiDeleteTagihan(token, kasId, id) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const res = ok(await db().from('tagihan').delete().eq('tagihan_id', String(id)).eq('kas_id', kasId).select('tagihan_id'));
  if (!res.length) throw new Error('Tagihan tidak ditemukan.');
  return { deleted: id };
}

async function apiPayTagihan(token, kasId, id, dompet, tanggal) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  if ((await settingNames(kasId, TIPE.DOMPET)).indexOf(dompet) < 0) throw new Error('Dompet tidak valid.');
  if (!validDate(tanggal)) throw new Error('Tanggal tidak valid.');
  const t = (await tagihanList(kasId)).find(x => x.id === id);
  if (!t) throw new Error('Tagihan tidak ditemukan.');
  if (t.lunas) throw new Error('Tagihan ini sudah lunas.');
  if (t.berhenti) throw new Error('Langganan ini sudah dihentikan. Aktifkan kembali untuk mencatat pembayaran.');
  const ke = t.terbayar + 1;
  const label = t.tenor > 0 ? t.nama + ' (' + ke + '/' + t.tenor + ')' : t.nama + ' ' + t.periode;
  const trxId = newId('TRX');
  ok(await db().from('transaksi').insert({
    id_transaksi: trxId, tanggal, jenis: 'Pengeluaran', dompet, nama_transaksi: safeText(label, 100), kategori: t.kategori, nominal: t.nominal,
    keterangan: safeText('Pembayaran periode ' + t.periode + (t.pemberi ? ' - ' + t.pemberi : ''), 500), rincian: t.rincian || null, user_id: user.user_id, kas_id: kasId
  }));
  const pay = await db().from('bayar_tagihan').insert({ bayar_id: newId('PAY'), tagihan_id: id, periode: t.periode, tanggal, nominal: t.nominal, id_transaksi: trxId });
  if (pay.error) {
    await db().from('transaksi').delete().eq('id_transaksi', trxId); // batalkan agar tidak ada transaksi yatim
    throw new Error(pay.error.message);
  }
  return { ke, periode: t.periode };
}

/* ============================ DEPOSITO ============================ */

function addMonthsToDate(iso, n) {
  const p = iso.split('-').map(Number);
  return dueDate(addMonth(p[0] + '-' + ('0' + p[1]).slice(-2), n), p[2]);
}

async function depositoList(kasId) {
  const today = todayStr();
  const all = ok(await db().from('deposito').select('*').eq('kas_id', kasId).order('created_at'));
  return all.map(d => {
    const pokok = Number(d.pokok) || 0, bunga = Number(d.bunga_persen) || 0, tenor = Number(d.tenor_bulan) || 0;
    const o = {
      id: d.dep_id, nama: d.nama, institusi: d.institusi, pokok, bunga, tenor,
      mulai: d.tanggal_mulai, jatuhTempo: d.jatuh_tempo, aro: !!d.aro,
      bungaKe: d.bunga_ke === 'Deposito' ? 'Deposito' : 'Tabungan',
      status: d.status, estBunga: Math.round(pokok * bunga / 100 * tenor / 12)
    };
    if (d.status === 'Cair') {
      o.tglCair = d.tanggal_cair;
      o.nominalCair = Number(d.nominal_cair) || 0;
      o.bungaDiterima = o.nominalCair - pokok;
    } else {
      o.selisihHari = daysBetween(today, o.jatuhTempo);
    }
    const next = all.find(x => x.sebelumnya_id === d.dep_id);
    if (next) o.lanjutKe = next.institusi;
    return o;
  }).sort((a, b) => a.status === b.status
    ? (a.status === 'Aktif' ? a.jatuhTempo.localeCompare(b.jatuhTempo) : String(b.tglCair).localeCompare(String(a.tglCair)))
    : (a.status === 'Aktif' ? -1 : 1));
}

async function depositoData(kasId) {
  const list = await depositoList(kasId);
  const year = todayStr().slice(0, 4);
  const r = { terblokir: 0, estBunga: 0, bungaTotal: 0, bungaTahunIni: 0 };
  const inst = {};
  list.forEach(x => {
    const g = inst[x.institusi] = inst[x.institusi] || { institusi: x.institusi, aktif: 0, jumlahAktif: 0, bunga: 0, jumlahCair: 0 };
    if (x.status === 'Aktif') {
      r.terblokir += x.pokok; r.estBunga += x.estBunga; g.aktif += x.pokok; g.jumlahAktif++;
    } else {
      r.bungaTotal += x.bungaDiterima; g.bunga += x.bungaDiterima; g.jumlahCair++;
      if (String(x.tglCair).slice(0, 4) === year) r.bungaTahunIni += x.bungaDiterima;
    }
  });
  r.perInstitusi = Object.keys(inst).map(k => inst[k]).sort((a, b) => (b.aktif - a.aktif) || (b.bunga - a.bunga));
  return { list, ringkas: r };
}

function depositoRow(kasId, d, sebelumnyaId) {
  d = d || {};
  const institusi = String(d.institusi || '').trim();
  if (!institusi) throw new Error('Bank / platform wajib diisi.');
  const pokok = Math.round(Number(d.pokok));
  if (!(pokok > 0)) throw new Error('Nominal deposito harus lebih dari 0.');
  const bunga = Number(d.bunga);
  if (!(bunga >= 0 && bunga <= 100)) throw new Error('Bunga per tahun tidak valid (0-100).');
  const tenor = Math.round(Number(d.tenor));
  if (!(tenor >= 1 && tenor <= 120)) throw new Error('Tenor harus 1-120 bulan.');
  if (!validDate(d.mulai)) throw new Error('Tanggal mulai tidak valid.');
  const nama = String(d.nama || '').trim() || 'Deposito ' + tenor + ' bulan';
  return {
    dep_id: newId('DEP'), kas_id: kasId, nama: safeText(nama, 80), institusi: safeText(institusi, 80), pokok, bunga_persen: bunga,
    tanggal_mulai: d.mulai, tenor_bulan: tenor, jatuh_tempo: addMonthsToDate(d.mulai, tenor), aro: !!d.aro, status: 'Aktif',
    sebelumnya_id: sebelumnyaId || null, tanggal_cair: null, nominal_cair: null,
    bunga_ke: APP.BUNGA_KE.indexOf(d.bungaKe) >= 0 ? d.bungaKe : 'Tabungan'
  };
}

async function apiSaveDeposito(token, kasId, d) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const row = depositoRow(kasId, d, '');
  ok(await db().from('deposito').insert(row));
  return { id: row.dep_id };
}

async function apiUpdateDeposito(token, kasId, id, d) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const row = depositoRow(kasId, d, '');
  const cur = ok(await db().from('deposito').select('status').eq('dep_id', String(id)).eq('kas_id', kasId).maybeSingle());
  if (!cur) throw new Error('Deposito tidak ditemukan.');
  if (cur.status === 'Cair') throw new Error('Deposito yang sudah dicairkan tidak dapat diubah.');
  ok(await db().from('deposito').update({
    nama: row.nama, institusi: row.institusi, pokok: row.pokok, bunga_persen: row.bunga_persen, tanggal_mulai: row.tanggal_mulai,
    tenor_bulan: row.tenor_bulan, jatuh_tempo: row.jatuh_tempo, aro: row.aro, bunga_ke: row.bunga_ke
  }).eq('dep_id', id).eq('kas_id', kasId));
  return { updated: id };
}

async function apiCairkanDeposito(token, kasId, id, tanggal, nominalCair, baru) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  if (!validDate(tanggal)) throw new Error('Tanggal cair tidak valid.');
  nominalCair = Math.round(Number(nominalCair));
  if (!(nominalCair > 0)) throw new Error('Total diterima harus lebih dari 0.');
  const cur = ok(await db().from('deposito').select('status,pokok').eq('dep_id', String(id)).eq('kas_id', kasId).maybeSingle());
  if (!cur) throw new Error('Deposito tidak ditemukan.');
  if (cur.status === 'Cair') throw new Error('Deposito ini sudah dicairkan.');
  const newRow = baru ? depositoRow(kasId, baru, id) : null;
  const upd = ok(await db().from('deposito').update({ status: 'Cair', tanggal_cair: tanggal, nominal_cair: nominalCair })
    .eq('dep_id', id).eq('kas_id', kasId).eq('status', 'Aktif').select('dep_id'));
  if (!upd.length) throw new Error('Deposito ini sudah dicairkan.');
  if (newRow) ok(await db().from('deposito').insert(newRow));
  return { bunga: nominalCair - (Number(cur.pokok) || 0), baruId: newRow ? newRow.dep_id : null };
}

async function apiDeleteDeposito(token, kasId, id) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  const res = ok(await db().from('deposito').delete().eq('dep_id', String(id)).eq('kas_id', kasId).select('dep_id'));
  if (!res.length) throw new Error('Deposito tidak ditemukan.');
  return { deleted: id };
}

/* ============================ SALDO AWAL ============================ */

async function apiSetSaldoAwal(token, kasId, dompet, nominal) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, true);
  if ((await settingNames(kasId, TIPE.DOMPET)).indexOf(dompet) < 0) throw new Error('Dompet tidak valid.');
  nominal = Math.round(Number(nominal));
  if (!isFinite(nominal)) throw new Error('Nominal tidak valid.');
  ok(await db().from('saldo_awal').upsert({ kas_id: kasId, dompet, saldo_awal: nominal }, { onConflict: 'kas_id,dompet' }));
  return { dompet, saldoAwal: nominal };
}

/* ============================ DASHBOARD ============================ */

const PER_HALAMAN = 10;

/** dari/sampai: yyyy-MM-dd; kosong = tanpa batas (semua waktu). halaman: nomor halaman daftar transaksi (10 per halaman). */
async function apiGetDashboard(token, kasId, dari, sampai, halaman, dompet, kategori, cari) {
  const user = await auth(token);
  const role = await requireRole(user.user_id, kasId, false);
  dari = validDate(dari) ? dari : '';
  sampai = validDate(sampai) ? sampai : '';
  dompet = typeof dompet === 'string' ? dompet.trim() : '';
  kategori = typeof kategori === 'string' ? kategori.trim() : '';
  cari = typeof cari === 'string' ? cari.trim().toLowerCase().slice(0, 100) : '';
  const cocok = (r) => {
    if (kategori && r.kategori !== kategori) return false;
    if (!cari) return true;
    if (String(r.nama_transaksi || '').toLowerCase().indexOf(cari) >= 0) return true;
    if (String(r.lokasi || '').toLowerCase().indexOf(cari) >= 0) return true;
    const items = r.rincian && Array.isArray(r.rincian.items) ? r.rincian.items : [];
    return items.some(it => String(it.nama || '').toLowerCase().indexOf(cari) >= 0);
  };
  if (dari && sampai && dari > sampai) { const x = dari; dari = sampai; sampai = x; }

  const rows = await fetchTransaksi(kasId);
  const [settings, saldoRows, tagihan, deposito, aksesRows] = await Promise.all([
    settingsData(kasId, rows),
    db().from('saldo_awal').select('dompet,saldo_awal').eq('kas_id', kasId).then(ok),
    tagihanList(kasId),
    depositoData(kasId),
    db().from('akses').select('user_id,role').eq('kas_id', kasId).order('created_at').then(ok)
  ]);

  const kasRow = ok(await db().from('buku_kas').select('pembuat_id').eq('kas_id', kasId).maybeSingle());
  const awal = Object.create(null), wallet = Object.create(null);
  settings.dompet.forEach(w => { awal[w.nama] = 0; wallet[w.nama] = 0; });
  saldoRows.forEach(s => {
    if (s.dompet in awal) { awal[s.dompet] = Number(s.saldo_awal) || 0; wallet[s.dompet] = awal[s.dompet]; }
  });

  let income = 0, expense = 0;
  const cat = {};
  const list = [];
  rows.forEach(r => {
    const nominal = Number(r.nominal) || 0;
    const tgl = String(r.tanggal).slice(0, 10);
    if (r.jenis === 'Transfer') {
      const p = String(r.dompet).split(' → ');
      if (p[0] in wallet) wallet[p[0]] -= nominal;
      if (p[1] in wallet) wallet[p[1]] += nominal;
    } else if (r.dompet in wallet) {
      wallet[r.dompet] += r.jenis === 'Pemasukan' ? nominal : -nominal;
    }
    if ((!dari || tgl >= dari) && (!sampai || tgl <= sampai) && (!dompet || r.dompet === dompet || (r.jenis === 'Transfer' && String(r.dompet).split(' → ').indexOf(dompet) >= 0)) && cocok(r)) {
      if (r.jenis === 'Pemasukan') income += nominal;
      if (r.jenis === 'Pengeluaran') { expense += nominal; cat[r.kategori] = (cat[r.kategori] || 0) + nominal; }
      list.push({ id: r.id_transaksi, tanggal: tgl, jenis: r.jenis, dompet: r.dompet, nama: r.nama_transaksi, kategori: r.kategori, nominal, keterangan: r.keterangan, lokasi: r.lokasi || '', lokasiId: r.lokasi_place_id || '', rincian: r.rincian || null, _uid: r.user_id });
    }
  });

  const totalTrx = list.length;
  const totalHalaman = Math.max(1, Math.ceil(totalTrx / PER_HALAMAN));
  halaman = Math.min(Math.max(1, Math.floor(Number(halaman)) || 1), totalHalaman);
  const recent = list.slice((halaman - 1) * PER_HALAMAN, halaman * PER_HALAMAN);
  const uids = Array.from(new Set(recent.map(x => x._uid).concat(aksesRows.map(a => a.user_id)).filter(Boolean)));
  const users = uids.length ? ok(await db().from('users').select('user_id,nama,email').in('user_id', uids)) : [];
  const byId = {};
  users.forEach(u => { byId[u.user_id] = u; });
  recent.forEach(x => { x.oleh = (byId[x._uid] || {}).nama || '-'; delete x._uid; });

  const hidden = {};
  settings.dompet.forEach(w => { hidden[w.nama] = w.sembunyi; });
  const wallets = settings.dompet.map(w => ({ dompet: w.nama, saldoAwal: awal[w.nama], saldo: wallet[w.nama] }))
    .filter(w => !hidden[w.dompet] || w.saldo !== 0 || w.saldoAwal !== 0);
  const balance = wallets.reduce((sum, w) => sum + w.saldo, 0);

  return {
    dari,
    sampai,
    halaman,
    totalHalaman,
    totalTrx,
    role,
    settings,
    balance,
    wallets,
    tagihan,
    deposito,
    income,
    expense,
    byCategory: Object.keys(cat).map(k => ({ kategori: k, total: cat[k] })).sort((a, b) => b.total - a.total),
    recent,
    members: aksesRows.map(a => ({ nama: (byId[a.user_id] || {}).nama || '-', email: (byId[a.user_id] || {}).email || '', role: a.role, pemilik: !!kasRow && a.user_id === kasRow.pembuat_id, saya: a.user_id === user.user_id }))
  };
}

/* ============================ SCAN STRUK (GEMINI) ============================ */

const SCAN_MIME = ['image/jpeg', 'image/png', 'image/webp'];
const SCAN_MAX_B64 = 6 * 1024 * 1024; // gambar sudah dikecilkan di browser sebelum dikirim
const SCAN_TIMEOUT_MS = 45000;
const SCAN_TIMEOUT_MSG = 'Pembacaan struk di server terlalu lama, silahkan coba lagi.';

const STRUK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    toko: { type: 'STRING' },
    tanggal: { type: 'STRING', description: 'Format yyyy-MM-dd. Kosongkan jika tidak terbaca.' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          nama: { type: 'STRING' },
          qty: { type: 'NUMBER' },
          harga: { type: 'NUMBER', description: 'Harga satuan dalam rupiah.' },
          diskon: { type: 'NUMBER', description: 'Total diskon untuk baris ini dalam rupiah, 0 jika tidak ada.' }
        },
        required: ['nama', 'qty', 'harga']
      }
    },
    pajak: { type: 'NUMBER', description: 'Nominal PPN atau pajak dalam rupiah, 0 jika tidak ada.' },
    pajakTermasuk: { type: 'BOOLEAN', description: 'true jika pajak sudah termasuk harga barang.' },
    total: { type: 'NUMBER', description: 'Total akhir yang tertera pada struk.' }
  },
  required: ['items']
};

/** Baca struk belanja dengan Gemini. Hanya mengembalikan draf; tidak menyimpan transaksi. */
async function apiScanStruk(token, kasId, imageBase64, mimeType) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, false);
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY belum diatur di server.');
  const model = String(process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
  mimeType = String(mimeType || '').toLowerCase();
  if (SCAN_MIME.indexOf(mimeType) < 0) throw new Error('Format gambar harus JPG, PNG, atau WebP.');
  imageBase64 = String(imageBase64 || '');
  if (!imageBase64) throw new Error('Gambar struk kosong.');
  if (imageBase64.length > SCAN_MAX_B64) throw new Error('Ukuran gambar terlalu besar. Coba foto ulang.');

  const prompt = 'Baca struk belanja pada gambar ini (bahasa Indonesia) dan kembalikan datanya sesuai skema. ' +
    'Harga adalah harga satuan per barang. Jika ada diskon pada barang, isi diskon dalam rupiah untuk baris tersebut. ' +
    'Jangan memasukkan subtotal, total, tunai, kembalian, atau pajak sebagai barang. ' +
    'Jika suatu nilai tidak terbaca, kosongkan atau isi 0 dan jangan menebak.';

  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SCAN_TIMEOUT_MS);
  let res;
  try {
  res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    signal: ctrl.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: imageBase64 } }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: STRUK_SCHEMA,
        temperature: 0,
        thinkingConfig: { thinkingLevel: 'MINIMAL' }
      }
    })
  });
  } catch (e) {
    console.info('[scan-struk] gagal sebelum respons', { model, ms: Date.now() - t0, error: e && e.name });
    if (e && e.name === 'AbortError') throw new Error(SCAN_TIMEOUT_MSG);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  console.info('[scan-struk] respons Gemini', { model, status: res.status, ms: Date.now() - t0 });
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || ('HTTP ' + res.status);
    throw new Error('Gagal membaca struk: ' + msg);
  }
  const parts = json && json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts;
  const text = Array.isArray(parts) ? parts.map(p => (p && p.text) || '').join('') : '';
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('Struk tidak dapat dibaca. Coba foto yang lebih jelas.'); }
  if (!data || typeof data !== 'object') throw new Error('Struk tidak dapat dibaca. Coba foto yang lebih jelas.');

  const items = (Array.isArray(data.items) ? data.items : []).slice(0, 100).map(it => {
    it = it || {};
    const qty = Math.round((Number(it.qty) || 1) * 1000) / 1000;
    return { nama: safeText(it.nama, 100), qty: qty > 0 ? qty : 1, harga: toNum(it.harga), diskon: toNum(it.diskon) };
  }).filter(it => it.nama && it.harga > 0);

  return {
    toko: safeText(data.toko, 100),
    tanggal: validDate(String(data.tanggal || '')) ? String(data.tanggal) : '',
    items,
    pajak: { nominal: toNum(data.pajak), termasuk: data.pajakTermasuk !== false },
    total: toNum(data.total)
  };
}

function toNum(v) {
  const n = Math.round(Number(v));
  return isFinite(n) && n > 0 ? n : 0;
}

/* ============================ LOKASI (GOOGLE PLACES) & CEK HARGA ============================ */

/**
 * Saran lokasi dari Google Places API (New) - Autocomplete. Aktif hanya bila GOOGLE_PLACES_API_KEY diatur di server;
 * kunci tidak pernah dikirim ke browser. Tanpa kunci, form lokasi tetap berfungsi sebagai teks biasa.
 */
async function apiCariLokasi(token, input) {
  await auth(token);
  const key = String(process.env.GOOGLE_PLACES_API_KEY || '').trim();
  if (!key) return { aktif: false, saran: [] };
  input = String(input || '').trim().slice(0, 100);
  if (input.length < 3) return { aktif: true, saran: [] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let res;
  try {
    res = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text'
      },
      body: JSON.stringify({ input, languageCode: 'id', regionCode: 'ID' })
    });
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'Pencarian lokasi terlalu lama.' : 'Gagal menghubungi Google Maps.');
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  if (!res.ok) throw new Error('Pencarian lokasi gagal: ' + ((json && json.error && json.error.message) || ('HTTP ' + res.status)));
  const saran = (json && Array.isArray(json.suggestions) ? json.suggestions : [])
    .map(x => x && x.placePrediction).filter(Boolean)
    .map(p => ({ id: String(p.placeId || ''), nama: safeText(p.text && p.text.text, 200) }))
    .filter(x => x.id && x.nama).slice(0, 5);
  return { aktif: true, saran };
}

/**
 * Cek Harga: cari nama barang di rincian semua transaksi Pengeluaran buku kas ini.
 * Semua kata yang diketik harus ada di nama barang (tanpa membedakan huruf besar/kecil).
 * Harga yang dibandingkan = harga satuan setelah diskon baris (pajak tidak dihitung).
 */
async function apiCariHarga(token, kasId, kata) {
  const user = await auth(token);
  await requireRole(user.user_id, kasId, false);
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const q = norm(kata).slice(0, 60);
  const tokens = q.split(' ').filter(Boolean).slice(0, 6);
  if (q.length < 2) return { kata: q, jumlah: 0, ringkas: null, perLokasi: [], daftar: [] };

  const rows = await fetchTransaksi(kasId); // sudah urut tanggal terbaru lebih dulu
  const all = [];
  for (const r of rows) {
    if (r.jenis !== 'Pengeluaran' || !r.rincian || !Array.isArray(r.rincian.items)) continue;
    for (const it of r.rincian.items) {
      const n = norm(it && it.nama);
      if (!n || !tokens.every(t => n.indexOf(t) >= 0)) continue;
      const qty = Number(it.qty) || 0, harga = Number(it.harga) || 0, diskon = Number(it.diskon) || 0;
      if (!(qty > 0 && harga > 0)) continue;
      all.push({
        nama: String(it.nama), qty, harga, diskon, hargaNet: Math.round((harga * qty - diskon) / qty),
        tanggal: String(r.tanggal).slice(0, 10), lokasi: r.lokasi || '', lokasiId: r.lokasi_place_id || '', transaksi: r.nama_transaksi
      });
    }
  }
  if (!all.length) return { kata: q, jumlah: 0, ringkas: null, perLokasi: [], daftar: [] };

  const pick = (a, b) => (b.hargaNet < a.hargaNet || (b.hargaNet === a.hargaNet && b.tanggal > a.tanggal) ? b : a);
  const pickMax = (a, b) => (b.hargaNet > a.hargaNet || (b.hargaNet === a.hargaNet && b.tanggal > a.tanggal) ? b : a);
  const brief = x => ({ hargaNet: x.hargaNet, tanggal: x.tanggal, lokasi: x.lokasi, nama: x.nama });
  const ringkas = {
    termurah: brief(all.reduce(pick)), termahal: brief(all.reduce(pickMax)), terbaru: brief(all[0]),
    rata: Math.round(all.reduce((s, x) => s + x.hargaNet, 0) / all.length)
  };

  const grp = new Map();
  for (const x of all) { // all urut terbaru dulu, jadi entri pertama tiap lokasi = pembelian terakhir di sana
    const k = x.lokasi || '';
    if (!grp.has(k)) grp.set(k, { lokasi: k, lokasiId: x.lokasiId, jumlah: 0, terakhir: brief(x), termurah: brief(x) });
    const g = grp.get(k);
    g.jumlah++;
    if (!g.lokasiId && x.lokasiId) g.lokasiId = x.lokasiId;
    if (x.hargaNet < g.termurah.hargaNet) g.termurah = brief(x);
  }
  const perLokasi = Array.from(grp.values()).sort((a, b) => a.terakhir.hargaNet - b.terakhir.hargaNet);

  return { kata: q, jumlah: all.length, ringkas, perLokasi, daftar: all.slice(0, 100) };
}

/* ============================ PENGINGAT EMAIL ============================ */

const rupiah = n => 'Rp ' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** Dipanggil oleh api/cron-pengingat.js. Mengembalikan jumlah email terkirim. */
export async function kirimPengingat(sendMail) {
  const users = ok(await db().from('users').select('user_id,email,nama'));
  const books = ok(await db().from('buku_kas').select('kas_id,nama_buku'));
  const akses = ok(await db().from('akses').select('kas_id,user_id'));
  const perUser = {};
  for (const b of books) {
    const due = (await tagihanList(b.kas_id)).filter(t => !t.lunas && !t.berhenti && t.selisihHari <= APP.REMIND_DAYS[t.siklus]);
    const dep = (await depositoList(b.kas_id)).filter(x => x.status === 'Aktif' && x.selisihHari <= 7);
    if (!due.length && !dep.length) continue;
    akses.filter(a => a.kas_id === b.kas_id).forEach(a => {
      (perUser[a.user_id] = perUser[a.user_id] || []).push({ kas: kasLabel(b.nama_buku), due, dep });
    });
  }
  let sent = 0;
  for (const uid of Object.keys(perUser)) {
    const u = users.find(x => x.user_id === uid);
    if (!u) continue;
    const lines = [];
    perUser[uid].forEach(g => {
      lines.push('[' + g.kas + ']');
      g.due.forEach(t => {
        const s = t.selisihHari < 0 ? 'TERLAMBAT ' + (-t.selisihHari) + ' hari'
          : t.selisihHari === 0 ? 'jatuh tempo HARI INI' : 'H-' + t.selisihHari + ' (' + t.jatuhTempo + ')';
        lines.push('- ' + t.nama + ': ' + rupiah(t.nominal) + ' - ' + s);
      });
      g.dep.forEach(x => {
        const s = x.selisihHari < 0 ? 'lewat ' + (-x.selisihHari) + ' hari'
          : x.selisihHari === 0 ? 'HARI INI' : 'H-' + x.selisihHari + ' (' + x.jatuhTempo + ')';
        lines.push('- Deposito ' + x.institusi + ' (' + x.nama + '): ' + rupiah(x.pokok) + ' jatuh tempo ' + s);
      });
      lines.push('');
    });
    await sendMail(u.email, 'Pengingat tagihan - ' + APP.TITLE, 'Halo ' + u.nama + ',\n\nTagihan dan deposito yang perlu diperhatikan:\n\n' + lines.join('\n'));
    sent++;
  }
  return sent;
}

/* ============================ DAFTAR FUNGSI YANG BOLEH DIPANGGIL ============================ */

export const handlers = {
  apiSignUp, apiLogin, apiBootstrap, apiRequestReset, apiResetPin, apiResetMemberPin, apiChangePin,
  apiCreateKas, apiAddCollaborator,
  apiAddTransaction, apiUpdateTransaction, apiDeleteTransaction,
  apiGetBelanja, apiSaveBelanja, apiUpdateBelanja, apiDeleteBelanja, apiConvertBelanja,
  apiSaveTagihan, apiUpdateTagihan, apiSetStatusTagihan, apiDeleteTagihan, apiPayTagihan,
  apiSaveDeposito, apiUpdateDeposito, apiCairkanDeposito, apiDeleteDeposito,
  apiAddSetting, apiRenameSetting, apiSetSettingHidden, apiDeleteSetting,
  apiSetSaldoAwal, apiGetDashboard, apiScanStruk, apiCariLokasi, apiCariHarga
};
