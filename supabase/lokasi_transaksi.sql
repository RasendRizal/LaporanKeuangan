-- Lokasi transaksi (opsional). Jalankan sekali di Supabase SQL Editor SEBELUM deploy kode baru.
-- lokasi          : nama tempat (teks bebas atau pilihan dari Google Maps)
-- lokasi_place_id : ID tempat Google (hanya terisi jika dipilih dari saran Google Maps), dipakai untuk tautan Maps yang akurat
alter table transaksi add column if not exists lokasi text not null default '';
alter table transaksi add column if not exists lokasi_place_id text;
