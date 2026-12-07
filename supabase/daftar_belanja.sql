-- Fitur Daftar Belanja. Jalankan sekali di Supabase SQL Editor.
-- items disimpan sebagai JSON: [{ "nama": "...", "qty": 2, "harga": 15000 }, ...]
-- total dihitung ulang oleh server (harga satuan x jumlah), jadi tidak bisa dipalsukan dari browser.
create table if not exists daftar_belanja (
  belanja_id    text primary key,
  kas_id        text not null references buku_kas(kas_id) on delete cascade,
  user_id       text references users(user_id) on delete set null,
  judul         text not null,
  lokasi        text not null default '',
  items         jsonb not null default '[]'::jsonb,
  total         bigint not null default 0,
  status        text not null default 'Aktif' check (status in ('Aktif', 'Dibeli')),
  id_transaksi  text,            -- diisi saat daftar dikonversi menjadi transaksi
  tanggal_beli  date,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists daftar_belanja_kas_idx on daftar_belanja (kas_id, status, created_at desc);

-- Kunci seperti tabel lain: tanpa policy, hanya server (secret key) yang bisa mengakses.
alter table daftar_belanja enable row level security;
revoke all on daftar_belanja from anon, authenticated;
