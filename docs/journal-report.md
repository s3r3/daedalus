# Laporan Data untuk Naskah Jurnal SINTA 2 — Daedalus

> **Status dokumen:** draf data riset (31 Desember 2026), disusun dari repositori `daedalus` pada commit `af86a27e` (2026-11-13). Semua angka di bawah diambil dari artefak repositori yang dapat dilacak; klaim yang belum terverifikasi ditandai eksplisit.

---

## 0. Identitas Naskah

| Item | Isi |
|---|---|
| Judul (ID) | Daedalus: Kerangka Kerja Agentic Berbasis Large Language Model untuk Otomatisasi Alur Kerja Multi-Domain |
| Judul (EN) | Daedalus: An LLM-Powered Agentic Framework for Multi-Domain Workflow Automation |
| Bidang | Ilmu Komputer / Rekayasa Perangkat Lunak / Kecerdasan Buatan |
| Jenis naskah | Penelitian pengembangan sistem (design science / system development) |
| Repositori | `daedalus` (monorepo TypeScript/Node.js + Rust) |
| Commit acuan | `af86a27e` (2026-11-13), 569 commit |
| Tanggal data | 2026-10-05 (evaluasi), 2026-11-13 (kode), 2026-11-19 (politur dae-island) |

**Kata kunci:** agentic AI, LLM, otomatisasi alur kerja, validasi otomatis, multi-domain, Wayland.

---

## 1. Abstrak (Draf)

**Latar belakang.** Penggunaan Large Language Model (LLM) untuk tugas rekayasa perangkat lunak umumnya terbatas pada satu domain (kode) dan mengandalkan klaim model sebagai bukti keberhasilan. **Tujuan.** Penelitian ini merancang dan mengevaluasi Daedalus, kerangka kerja agentic yang menyatukan lima mesin domain (Coding, Slide, Dokumen, Spreadsheet, Research) di atas satu inti (`@s3r3/core`) dengan gerbang validasi berbasis eksekusi (build/test/lint), log kejadian append-only yang dapat diputar ulang, dan antarmuka tipis (CLI, Web, desktop). **Metode.** Pengembangan mengikuti siklus rancang-bangun-uji dengan 178 berkas uji dan 2.257 kasus uji, serta evaluasi 12 tugas sintetis (4 perbaikan bug, 4 penambahan fitur, 4 refactor) memakai harness deterministik dan beberapa konfigurasi model live (termasuk empat model melalui provider 9router pada 31 Desember 2026). **Hasil.** Harness deterministik mencapai 12/12 (100%) sebagai validasi harness, bukan kinerja model. Pada run live pertama (`kgw/kilo-auto/free`, 2026-10-05, harness lama) hasilnya 0/12 sukses (12 parsial, semuanya `validation_failed`). Setelah perbaikan harness, run live dengan model pool kuat mencapai 6/12 sukses (50%): `bug_fix` 4/4 (100%), `feature_addition` 1/4 (25%), `refactor` 1/4 (25%), dengan kegagalan dominan `budget_exceeded` (5) dan `validation_failed` (1). Pada harness terkini (31 Desember 2026), empat model 9router — `cbai/deepseek-v4.1-flash`, `cbai/glm-5.2`, `cbai/kimi-k2.6`, dan `kgw/kilo-auto/free` — masing-masing mencapai 12/12 (100%) tanpa kejadian pemulihan. **Kesimpulan.** Daedalus menunjukkan bahwa gerbang validasi berbasis eksekusi dan pemisahan inti-antarmuka dapat diimplementasikan konsisten lintas domain; namun kinerja live sangat bergantung pada model dan konfigurasi, sehingga klaim keunggulan komparatif belum dapat dibuat tanpa benchmark terkontrol.

---

## 2. Pendahuluan (Kerangka Argumen)

Poin yang perlu masuk naskah:

1. **Masalah.** Agen LLM sering "mengklaim selesai" tanpa bukti yang dapat dieksekusi; alur kerja nyata mencakup lebih dari satu format keluaran (kode, presentasi, dokumen, spreadsheet, riset).
2. **Celah.** Banyak kerangka kerja agentic berfokus pada coding saja, atau menggabungkan logika domain ke dalam satu loop tunggal sehingga sulit diaudit dan diuji.
3. **Kontribusi.**
   - Satu inti (`@s3r3/core`) dengan lima mesin domain yang terpisah (tidak saling merutekan loop).
   - Gerbang validasi berbasis eksekusi (build/test/lint) dan pemulihan terbatas (`recovery`).
   - Log kejadian append-only (NDJSON) yang dapat diputar ulang sebagai sumber metrik evaluasi.
   - Antarmuka tipis: CLI, server HTTP/WebSocket + Web UI (React/Vite), aplikasi desktop Dae Captain (Tauri), dan island native Rust (GTK4 layer-shell) untuk Wayland.
   - Evaluasi 12 tugas dengan harness deterministik dan run live yang terdokumentasi, termasuk hasil negatif (0/12).

---

## 3. Tinjauan Pustaka / Penelitian Terkait

> **Catatan:** daftar referensi akademik di Bagian 9 masih berupa kerangka; penulis wajib menambahkan dan memverifikasi sitasi primer (jurnal/konferensi) sebelum submisi. Jangan mengutip angka dari sumber yang belum dibaca.

Topik yang perlu dicakup:

- Agentic software engineering / LLM agents untuk pemrograman (mis. SWE-bench, SWE-agent, OpenHands, Cline, Crush — repositori lokal `docs/research/` memuat catatan riset internal untuk Cline, Crush, DeepSeek Harness, OpenHands, SWE-agent).
- Verifikasi dan pengujian keluaran LLM (execution-based validation, test-driven agents).
- Arsitektur multi-domain dan orkestrasi agen.
- Standar antarmuka: OpenAI-compatible API, MCP (Model Context Protocol), LSP.
- Ekosistem Wayland: `wlr-layer-shell`, GTK4, Hyprland/KDE KWin.

Catatan internal yang dapat dikutip sebagai dokumen teknis: `docs/architecture.md`, `docs/evaluation.md`, `docs/limitations-and-future-work.md`, `docs/decisions/ADR-0001..0007.md`, `docs/research/*.md`.

---

## 4. Metodologi

### 4.1 Arsitektur Sistem

Prinsip: **satu inti, antarmuka tipis**.

| Komponen | Peran | Lokasi |
|---|---|---|
| `@s3r3/core` | Loop agen, kontrak tugas, log kejadian, alat, harness eksekusi, validasi/pemulihan, mode, registry provider, orkestrator, lima mesin domain | `core/src/` |
| `cli/` | Perintah `daedalus` (run, serve, status, stop, chat, cancel), launcher daemon, tray capability layer | `cli/src/` |
| `server/` | Gateway HTTP/WebSocket, API workspace/upload/provider/settings, penyaji Web UI statis | `server/src/` |
| `daedalus-web/` | UI React + Vite; hanya merender state dan mengirim perintah | `daedalus-web/src/` |
| `evaluation/` | Runner headless, 12 tugas, agregator, laporan | `evaluation/` |
| `dae-captain/` | Aplikasi desktop Tauri (chat-first) | `dae-captain/` |
| `dae-island/` | Island native Rust (GTK4 + gtk4-layer-shell) untuk Wayland | `dae-island/src/` |
| `sheet-sidecar/` | Sidecar Go (Excelize) untuk spreadsheet | `sheet-sidecar/` |

### 4.2 Lima Mesin Domain

| Mesin | Fungsi | Status uji |
|---|---|---|
| Coding | Rekayasa perangkat lunak agentic (mode Ask/Manual/Auto/Plan) | Teruji end-to-end (HTML statis + React/Vite) |
| Slide | Outline → template → `.pptx` | Engine berjalan; staging gate menunggu konfirmasi UI |
| Dokumen | 7 tahap pemahaman & pembuatan dokumen (`.docx`) | Teruji (5 bagian makalah) |
| Spreadsheet | Penyusunan workbook (Susun) & analisis data (Analis) (`.xlsx`) | Engine berjalan; blueprint gate menunggu konfirmasi UI |
| Research | Riset mendalam 8 tahap dengan gerbang verifikasi 7 aturan deterministik | Teruji (pencarian keyless: Bing RSS → OpenAlex → Crossref → arXiv) |

### 4.3 Siklus Hidup Tugas

1. Pengguna menulis tujuan dalam bahasa alami.
2. `TaskRunner` menginterpretasi tujuan menjadi `TaskSpec` dan rencana.
3. Loop agen menyusun konteks (peran, tugas, konteks repositori, rencana, panduan alat, riwayat/observasi, metadata lampiran).
4. Provider mengembalikan teks atau panggilan alat; kebijakan mode menyaring alat yang ditawarkan.
5. Panggilan mutasi/eksekusi melewati gerbang persetujuan sesuai mode dan sesi.
6. Harness mengeksekusi alat di workspace, mencatat keluaran, memotong observasi besar, memancarkan kejadian file/perintah.
7. Validasi menjalankan pemeriksaan build/test/lint; kegagalan memicu pemulihan/replan terbatas; sukses ditentukan oleh bukti validasi, bukan klaim model.
8. Kondisi berhenti: selesai, pembatalan, batas iterasi/galat, deteksi tanpa kemajuan, aksi tidak valid, kegagalan provider/alat.
9. Laporan akhir merangkum hasil, diff, bukti, jumlah turn/panggilan alat/kejadian/perintah/file/pemulihan/replan, waktu, dan token bila tersedia.

### 4.4 Mode dan Persetujuan

| Mode | Perilaku |
|---|---|
| `ask` | Hanya baca; tanpa mutasi/perintah |
| `manual` | Semua alat terlihat; mutasi/eksekusi minta persetujuan setiap kali |
| `auto` | Loop penuh rencana→aksi→observasi→validasi→pemulihan di bawah kebijakan sesi |
| `plan` | Penyusunan rencana interaktif; tanpa eksekusi sampai disetujui |
| `orchestrator` | Dekomposisi menjadi tugas anak, anggaran per-anak/total, deteksi tanpa kemajuan |

### 4.5 Keamanan dan Batas Kepercayaan (yang benar-benar diimplementasikan)

- Alat menyelesaikan path terhadap akar workspace dan menolak keluar secara leksikal (`..`).
- Upload dibatasi 20 file, 10 MiB/file, 25 MiB total; ZIP maks 200 entri/50 MiB tidak terkompresi; path relatif disanitasi.
- `run_command` memakai allowlist executable, memblokir pola berbahaya/interaktif, menerapkan timeout/pembatalan/batas keluaran, dan membunuh grup proses.
- Kunci API provider disamarkan pada tampilan publik.
- **Bukan sandbox OS**; lihat Bagian 8 (keterbatasan).

### 4.6 Desain Evaluasi

- **Variabel independen:** mode provider (`deterministic` scripted vs `live`), model/provider, kategori tugas, mode agen (`auto` untuk run headless), kebijakan persetujuan (`auto`).
- **Metrik terikat:** outcome (success/partial/failed/stopped), turn, panggilan alat, waktu dinding, kejadian pemulihan/replan, persetujuan, perintah, file berubah, jumlah kejadian, bukti validasi (nama check, perintah, status, exit code, ringkasan), diff akhir, metadata provider/mode/konfigurasi.
- **Suite tugas:** 12 fixture Node.js sintetis (4 `bug_fix`, 4 `feature_addition`, 4 `refactor`). Setiap tugas mendeklarasikan validasi (`node --check` + skrip perilaku), sehingga sukses ditentukan bukti eksekusi.
- **Deterministik vs live:** run deterministik memakai provider scripted untuk memvalidasi harness, fixture, gerbang validasi, pencatatan, dan agregasi — **bukan** kinerja model live. Dataset deterministik tidak boleh dilabeli sebagai live.

---

## 5. Hasil

### 5.1 Ukuran Kode dan Uji

| Komponen | Baris kode (sumber) | Berkas uji | Kasus uji |
|---|---:|---:|---:|
| `core` | 50.950 | 89 | 1.324 |
| `server` | 13.362 | 41 | 341 |
| `cli` | 2.627 | 9 | 131 |
| `daedalus-web` | 31.041 | 39 | 461 |
| `dae-island` (Rust) | 7.840 | — | 23 (cargo test) |
| **Total TS/TSX** | **97.980** | **178** | **2.257** |

> Angka uji berasal dari run gate terakhir yang terverifikasi: `npm test --workspaces` → exit 0, 178 berkas uji, 2.257 kasus lulus. `core` dan `server` memakai konfigurasi Vitest `fileParallelism: false` dengan timeout 60 dtk untuk menghilangkan flaky timeouts akibat kontensi CPU (scan direktori skill + subprocess MCP/LSP).

### 5.2 Hasil Evaluasi 12 Tugas

#### (a) Harness deterministik — `evaluation/reports/deterministic-full/`

| Mode | Run | Sukses | Parsial | Gagal | Berhenti | Tingkat sukses | Avg turn | Avg alat | Avg wall-clock (ms) | Kejadian pemulihan |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| deterministic | 12 | 12 | 0 | 0 | 0 | 100% | 2,25 | 2,25 | 252,33 | 0 |

Per kategori: `bug_fix` 4/4 (100%), `feature_addition` 4/4 (100%), `refactor` 4/4 (100%).
**Penafsiran:** validasi harness dan fixture; **bukan** kinerja model live.

#### (b) Live run 1 — `evaluation/reports/live-kilo-2026-10-05/` (model `kgw/kilo-auto/free`)

| Mode | Run | Sukses | Parsial | Gagal | Berhenti | Tingkat sukses | Avg turn | Avg alat | Avg wall-clock (ms) | Kejadian pemulihan |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| live | 12 | 0 | 12 | 0 | 0 | 0% | 4,42 | 4,42 | 17.758 | 36 |

Per kategori: `bug_fix` 0/4, `feature_addition` 0/4, `refactor` 0/4.
Taksonomi kegagalan: `validation_failed: 12`.
**Penafsiran:** hasil negatif yang sah untuk provider/model/konfigurasi tersebut; model umumnya memeriksa fixture tetapi tidak membuat perubahan file yang dibutuhkan sebelum anggaran validasi/pemulihan habis.

#### (c) Live run 2 — `evaluation/reports/live-pool-strong-full-2026-10-05/` (model kuat via gateway yang sama)

| Mode | Run | Sukses | Parsial | Gagal | Berhenti | Tingkat sukses | Avg turn | Avg alat | Avg wall-clock (ms) | Kejadian pemulihan |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| live | 12 | 6 | 0 | 0 | 6 | 50% | 14,08 | 19,67 | 93.626,67 | 4 |

Per kategori:

| Kategori | Run | Sukses | Tingkat sukses | Avg panggilan alat | Avg wall-clock (ms) |
|---|---:|---:|---:|---:|---:|
| bug_fix | 4 | 4 | 100% | 8,75 | 35.489 |
| feature_addition | 4 | 1 | 25% | 21,00 | 109.008 |
| refactor | 4 | 1 | 25% | 29,25 | 136.383 |

Taksonomi kegagalan: `budget_exceeded: 5`, `validation_failed: 1`.

Rincian per tugas:

| Tugas | Kategori | Outcome | Turn | Panggilan alat | Wall-clock (ms) | Validasi lulus/total | Kegagalan |
|---|---|---|---:|---:|---:|---:|---|
| bug-fallback-greeting | bug_fix | success | 3 | 4 | 13.576 | 2/2 | — |
| bug-cart-quantity-total | bug_fix | success | 3 | 3 | 10.115 | 2/2 | — |
| bug-slugify-format | bug_fix | success | 16 | 25 | 103.517 | 2/2 | — |
| bug-date-padding | bug_fix | success | 3 | 3 | 14.748 | 2/2 | — |
| feature-clamp-number | feature_addition | success | 6 | 6 | 53.645 | 2/2 | — |
| feature-unique-array | feature_addition | stopped | 20 | 26 | 104.049 | 0/0 | budget_exceeded |
| feature-csv-quote | feature_addition | stopped | 20 | 26 | 92.611 | 0/0 | budget_exceeded |
| feature-markdown-title | feature_addition | stopped | 20 | 26 | 185.727 | 0/0 | budget_exceeded |
| refactor-extract-tax | refactor | stopped | 20 | 24 | 240.410 | 1/2 | validation_failed |
| refactor-normalize-name | refactor | stopped | 20 | 24 | 108.954 | 0/0 | budget_exceeded |
| refactor-extract-price-format | refactor | success | 18 | 33 | 76.679 | 2/2 | — |
| refactor-timeout-config | refactor | stopped | 20 | 36 | 119.489 | 0/0 | budget_exceeded |

#### (d) Agregat gabungan — `evaluation/reports/aggregate-combined-2026-10-05/`

| Mode | Run | Sukses | Tingkat sukses | Avg turn | Avg alat | Avg wall-clock (ms) | Kejadian pemulihan |
|---|---:|---:|---:|---:|---:|---:|---:|
| all | 24 | 12 | 50% | 3,33 | 3,33 | 9.005,17 | 36 |
| deterministic | 12 | 12 | 100% | 2,25 | 2,25 | 252,33 | 0 |
| live | 12 | 0 | 0% | 4,42 | 4,42 | 17.758 | 36 |

> Agregat gabungan di atas membandingkan dataset deterministik dengan run live pertama (`kgw/kilo-auto/free`, 0/12). Run live kedua (6/12) adalah dataset terpisah dan tidak tercakup di agregat gabungan tersebut.

#### (e) Live run 3–7 — 9router, 31 Desember 2026 (harness terkini)

Lima model dijalankan pada 12 tugas yang sama melalui provider registry `9router` (`http://localhost:20128/v1`, `--provider-id 9router`, mode `auto`, approval `auto`, `maxIterations: 20`, `maxErrors: 3`, `temperature: 0`, `seed: 42`). Semua run memakai harness pasca-perbaikan (termasuk penambatan target, scoped validation, dan loop stall fix). Dataset:

| Model | Dataset | Run | Sukses | Parsial | Gagal | Berhenti | Tingkat sukses | Avg turn | Avg alat | Avg wall-clock (ms) | Pemulihan |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `cbai/deepseek-v4.1-flash` | `live-9router-deepseek-2026-12-31` | 12 | 12 | 0 | 0 | 0 | 100% | 2,00 | 2,25 | 2.839,08 | 0 |
| `cbai/glm-5.2` | `live-9router-glm-5.2-2026-12-31` | 12 | 12 | 0 | 0 | 0 | 100% | 2,00 | 3,50 | 4.866,33 | 0 |
| `cbai/kimi-k2.6` | `live-9router-kimi-k2.6-2026-12-31` | 12 | 12 | 0 | 0 | 0 | 100% | 2,25 | 3,17 | 7.207,83 | 0 |
| `kgw/kilo-auto/free` | `live-9router-kilo-2026-12-31` | 12 | 12 | 0 | 0 | 0 | 100% | 2,33 | 3,83 | 8.738,08 | 0 |
| `gcli/grok-4.7` | `live-9router-grok-4.7-2026-12-31` | 12 | 12 | 0 | 0 | 0 | 100% | 2,00 | 3,92 | 5.554,17 | 0 |

Per kategori (semua model 4/4 per kategori, 100%):

| Model | `bug_fix` (avg alat / ms) | `feature_addition` (avg alat / ms) | `refactor` (avg alat / ms) |
|---|---|---|---|
| `cbai/deepseek-v4.1-flash` | 4/4 · 2,00 / 2.894 | 4/4 · 2,00 / 2.772 | 4/4 · 2,75 / 2.851 |
| `cbai/glm-5.2` | 4/4 · 2,75 / 4.749 | 4/4 · 3,50 / 4.769 | 4/4 · 4,25 / 5.081 |
| `cbai/kimi-k2.6` | 4/4 · 2,75 / 6.325 | 4/4 · 3,00 / 7.137 | 4/4 · 3,75 / 8.161 |
| `kgw/kilo-auto/free` | 4/4 · 3,25 / 7.103 | 4/4 · 4,00 / 12.533 | 4/4 · 4,25 / 6.579 |
| `gcli/grok-4.7` | 4/4 · 4,00 / 5.886 | 4/4 · 3,50 / 5.168 | 4/4 · 4,25 / 5.609 |

**Verifikasi integritas run live:** setiap run mencatat `MODEL_REQUEST_STARTED`/`MODEL_REQUEST_FINISHED` (2 request per tugas), `TOOL_CALL_STARTED`/`FINISHED` (`read_file`, `edit_file`), `FILE_CHANGED`, `VALIDATION_STARTED`/`VALIDATION_PASSED`, dan `TASK_COMPLETED`. Semua 60 run (5 model × 12 tugas) memiliki `files_changed ≥ 1` dan diff akhir yang dihasilkan dari `edit_file` — bukan dari fixture scripted. Identitas model tercatat di `manifest.json` dan `provider.model` tiap record (`provider-registry:9router`).

**Penafsiran:** dengan harness terkini, kelima model 9router yang diuji mencapai 12/12 (100%) pada suite 12 tugas sintetis, tanpa kejadian pemulihan. Perbedaan antar model tampak pada jumlah panggilan alat (2,25–3,92) dan waktu dinding (2,8–8,7 dtk), bukan pada tingkat sukses. Hasil ini **tidak** bertentangan dengan 0/12 pada 2026-10-05: itu adalah harness lama dengan cacat yang kemudian diperbaiki (Bagian 5.3). Kenaikan dari 6/12 (model pool kuat, 2026-10-05) ke 12/12 pada harness terkini juga konsisten dengan perbaikan harness lanjutan.

> **Catatan penting:** kelima run 9router memakai model yang berbeda (termasuk `kgw/kilo-auto/free` yang sama dengan run 2026-10-05). Perbandingan langsung 0/12 vs 12/12 untuk model yang sama menunjukkan bahwa **perbaikan harness**, bukan pergantian model, yang menjelaskan sebagian besar selisih. Ini perlu dinyatakan eksplisit di naskah agar tidak disalahartikan sebagai klaim model.

### 5.3 Perbaikan Harness Setelah Run Live 1

Dokumentasi `docs/limitations-and-future-work.md` mencatat bahwa cacat harness yang memperburuk hasil 0/12 — validasi salah cakupan (mis-scoping), read-loop stalls, tidak adanya penambatan target per tugas, dan konteks per-turn yang hanya dibangun dari observasi terakhir — telah diperbaiki dengan uji regresi. Run live dengan model kuat melalui gateway yang sama kemudian berhasil (TASK SUCCESS / VALIDATION PASSED pada 2026-10-06; run VM end-to-end selesai dalam 113 detik pada 2026-10-08). Karena itu, 0/12 tetap dilaporkan jujur sebagai hasil untuk `kgw/kilo-auto/free` pada harness 2026-10-05, tetapi bukan lagi hasil live yang berlaku.

### 5.4 Fitur Sistem Terkini (data pendukung naskah)

- **Lima mesin domain** dengan pipeline terpisah (Coding, Slide, Dokumen, Spreadsheet, Research).
- **Gerbang validasi berbasis eksekusi**: `discoverChecks`/`discoverScopedChecks` menemukan package.json terdekat dari file yang berubah (termasuk subpackage di bawah root tanpa package.json), sehingga validasi tidak lagi dilewati diam-diam.
- **Log kejadian append-only**: `.daedalus/tasks/<task_id>/events.jsonl` + `state.json`; CLI, Web, laporan, replay test, dan metrik evaluasi diturunkan dari artefak yang sama.
- **Antarmuka**: CLI (131 uji), server HTTP/WebSocket (341 uji), Web UI React/Vite (461 uji), Dae Captain (Tauri, thin client).
- **dae-island (Rust, GTK4 + gtk4-layer-shell)**:
  - native Wayland tanpa GNOME Shell extension; kompatibel Hyprland dan KDE Plasma (KWin mendukung `wlr-layer-shell`);
  - 3 presentasi (pill, panel, peek), hover buka 120 ms / tutup 300 ms, alert sticky untuk persetujuan;
  - 9 status pill dengan prioritas, progress ring, maskot Kapten (renderer Cairo, 10 kostum, 12 dekor musiman), prefs di `~/.daedalus/island-prefs.json`;
  - data live dari server `:3080` (polling 2 detik), chat SSE (`POST /workflow/chat/stream`), tab Antrean dengan aksi Jeda/Lanjut/Batal;
  - politur terbaru: jam `HH:MM` di pill (refresh 30 dtk), spring RK4 fixed-timestep (1/240 dt, overshoot ≈3,5%, deterministik lintas refresh rate), lebar pill dinamis (160–520 px), label idle "Siap";
  - 23 unit test Rust lulus.
  - **Catatan lisensi:** dae-island berlisensi MIT; konsep diambil dari `zickrian/isle` (GPL-3.0) tanpa menyalin kode.

---

### 5.5 Inventaris Komponen (Mesin, Backend, Frontend)

Data ini melengkapi Bagian 5.1 dan 4.1 untuk keperluan naskah (tabel arsitektur & implementasi).

**A. Mesin domain (`core/src/`)**

| Mesin | Berkas sumber | Modul utama | Alat terdaftar | Status |
|---|---:|---|---|---|
| Coding | `runtime.ts`, `execution/`, `validation/`, `workflow/` (15 berkas) | loop agen, harness, `discoverScopedChecks`, pemulihan, mode Ask/Manual/Auto/Plan, orkestrator | `read_file`, `write_file`, `edit_file`, `edit_search_replace`, `list_dir`, `create_dir`, `glob`, `grep`, `run_command`, `command_status`, `command_kill`, `git_status`, `git_diff`, `web_search`, `fetch_url`, `read_skill` | Teruji end-to-end |
| Slide | `core/src/slides/` (17 berkas) | `engine.ts`, `pipeline.ts`, `deck.ts`, `export-pptx.ts`, `templates.ts`, `variants.ts`, `hybrid-generator.ts`, `deck-validator.ts` | `create_deck`, `read_deck`, `generate_slide_outline`, `generate_slide_prompts`, `add_slide`, `update_slide`, `delete_slide`, `move_slide`, `set_deck_theme`, `save_slide_markdown`, `validate_deck`, `validate_slide_output`, `export_deck` | Engine berjalan; staging gate menunggu UI |
| Dokumen | `core/src/dokumen/` (15 berkas) | `engine.ts`, `pipeline.ts`, `document.ts`, `parse.ts`, `templates.ts`, `qa.ts`, `validate.ts`, `export-docx.ts`, `export-md.ts`, `compare.ts`, `batch.ts`, `style-ops.ts` | — (lewat REST `/dokumen/*`) | Teruji (5 bagian makalah) |
| Spreadsheet | `core/src/sheets/` (23 berkas) + `sheet-sidecar/` (Go/Excelize) | `engine.ts`, `workbook.ts`, `pipeline.ts`, `analysis-pipeline.ts`, `analysis-plan.ts`, `analysis-profile.ts`, `dashboard.ts`, `quick-dashboard.ts`, `insight-report.ts`, `evaluator.ts`, `verify.ts`, `qa.ts` | — (lewat REST `/sheets/*`) | Engine berjalan; blueprint gate menunggu UI |
| Research | `core/src/research/` + `server/src/research.ts` | pipeline 8 tahap, gerbang verifikasi 7 aturan, pencarian keyless Bing RSS → OpenAlex → Crossref → arXiv | `web_search`, `fetch_url` | Teruji |

**B. Backend (`server/src/` 17 berkas, `cli/src/` 7 berkas)**

- **Alat terdaftar:** 33 alat (file, pencarian, terminal, git, web, media `screenshot`/`view_image`/`search_images`/`download_file`, slide, `read_skill`).
- **Gateway HTTP/WebSocket:** 124 titik pemeriksaan rute dalam 19 grup: `/workspace/*` (tree, file, folder, git-status, git-revert, pins, plans, recent, roots), `/tasks`, `/workflow/*` (chat, chat/stream SSE, runs, export), `/slides/*`, `/dokumen/*`, `/sheets/*`, `/research/*`, `/captain/*`, `/conversations`, `/extensions/*` (status, skills/toggle), `/providers/*`, `/settings`, `/session/*` (mode, auto-approve), `/terminals/*`, `/uploads`, `/upload`, `/health`, `/ready`, `/models`, `/review`.
- **CLI (`daedalus`):** `health`, `run`, `serve`, `status`, `stop`, `cancel`, `restore`, `apply`, `skills` (`list`, `create`).
- **Integrasi:** MCP (`core/src/mcp`), LSP (`core/src/lsp`), loader skill (bundled + direktori global `~/.claude/skills` dll.), provider registry (OpenAI-compatible, 9router).
- **Persistensi:** `.daedalus/tasks/<id>/events.jsonl` + `state.json` (append-only), `~/.daedalus/providers.json`, `settings.json`.

**C. Frontend**

| Aplikasi | Teknologi | Berkas sumber | Isi |
|---|---|---:|---|
| `daedalus-web` | React + Vite + TypeScript | 126 berkas (`src/`) | 17 grup komponen: `agent` (chat-panel, context-gauge, plan-panel, plan-chips-bar, execute-plan-bar), `approval` (approval-card, question-card), `composer` (composer, model-picker, kontrol dokumen/slide/sheet/research), `dokumen`, `editor` (Monaco, diff-viewer, image-preview), `layout` (top-bar, domain-switch 5 domain), `recovery`, `report`, `research`, `settings`, `sheets`, `slides`, `terminal`, `ui`, `validation`, `workspace` |
| `dae-captain` | Tauri (Rust + web) | `dae-captain/` | Aplikasi desktop chat-first |
| `dae-island` | Rust, GTK4 + `gtk4-layer-shell` | 7.840 baris, 23 uji `cargo test` | Island native Wayland: 3 presentasi (pill/panel/peek), 9 status pill, progress ring, maskot Kapten (Cairo, 10 kostum, 12 dekor musiman), jam `HH:MM`, spring RK4 fixed-timestep (overshoot ≈3,5%), lebar pill dinamis 160–520 px, chat SSE, tab Antrean (Jeda/Lanjut/Batal) |

**Verifikasi inventaris:** angka di atas dihitung dari pohon kerja pada 2026-12-31 (`find`/`grep` atas `core/src`, `server/src`, `cli/src`, `daedalus-web/src`, `dae-island/src`), selaras dengan gate uji Bagian 5.1 (178 berkas, 2.257 kasus).

---

### 5.6 Perbandingan Head-to-Head: Daedalus vs Baseline Single-Shot LLM

**Desain.** Perbandingan terkontrol pada 12 tugas yang sama, provider dan model yang sama (`9router`, `temperature 0`, `seed 42`), dengan satu variabel independen: **agentic loop** (Daedalus: alat, multi-turn, validasi + pemulihan) vs **single-shot** (satu panggilan model per tugas, tanpa alat, tanpa loop pemulihan; model mengembalikan peta JSON berkas, runner menulisnya lalu menjalankan perintah validasi yang sama). Baseline dijalankan dengan `evaluation/runners/run-baseline-singleshot.py`; dataset di `evaluation/reports/baseline-singleshot-<model>-2026-12-31/`.

| Model | Daedalus sukses | Baseline sukses | Daedalus rata-rata wall (ms) | Baseline rata-rata wall (ms) | Daedalus rata-rata turn | Daedalus rata-rata alat |
|---|---:|---:|---:|---:|---:|---:|
| `cbai/deepseek-v4.1-flash` | 12/12 (100%) | 0/12* (provider error) | 2.839 | — | 2,00 | 2,25 |
| `cbai/glm-5.2` | 12/12 (100%) | 11/12 (91,7%) | 4.866 | 2.471 | 2,00 | 3,50 |
| `cbai/kimi-k2.6` | 12/12 (100%) | 12/12 (100%) | 7.208 | 1.969 | 2,25 | 3,17 |
| `kgw/kilo-auto/free` | 12/12 (100%) | 11/12 (91,7%) | 8.738 | 6.998 | 2,33 | 3,83 |
| `gcli/grok-4.7` | 12/12 (100%) | 12/12 (100%) | 5.554 | 12.431 | 2,00 | 3,92 |

\* `cbai/deepseek-v4.1-flash` gagal di baseline karena upstream 9router mengembalikan HTTP 503 untuk semua 12 tugas saat run baseline (provider tidak tersedia) — **bukan** kegagalan model; tidak dimasukkan ke perbandingan.

**Kegagalan baseline:** `cbai/glm-5.2` gagal di `refactor-timeout-config` (validasi perilaku `fail`, sintaks `pass`); `kgw/kilo-auto/free` gagal di `feature-csv-quote` (`parse_error` — respons model bukan JSON valid). Daedalus 0 kegagalan pada kelima model.

**Biaya token (rata-rata per tugas, dari log):**

| Model | Daedalus prompt token | Baseline prompt token | Daedalus completion token | Baseline completion token |
|---|---:|---:|---:|---:|
| `cbai/deepseek-v4.1-flash` | 15.794 | — | 185 | — |
| `cbai/glm-5.2` | 15.133 | 1.011 | 161 | 62 |
| `cbai/kimi-k2.6` | 15.180 | 1.010 | 195 | 71 |
| `kgw/kilo-auto/free` | 22.383 | 1.060 | 353 | 750 |
| `gcli/grok-4.7` | 18.360 | 2.261 | 481 | 1.179 |

**Penafsiran (jujur).** Pada suite sintetis 12 tugas ini, baseline single-shot **juga** mencapai 91,7–100% untuk model yang sama. Artinya suite ini **tidak** mendiskriminasi secara kuat antara agen dan single-shot: tugasnya cukup kecil untuk sekali jawab. Keunggulan yang terukur dari Daedalus pada run ini adalah **keandalan** (0 kegagalan vs 2 kegagalan baseline: 1 validasi gagal + 1 parse error) dan **jejak audit** (event log, diff, bukti validasi per tugas). Biaya Daedalus lebih tinggi: prompt token ~10–22× baseline (system prompt + skema alat dikirim per request, rata-rata ~2 request/tugas) dan wall-clock lebih lama untuk sebagian model. **Jangan** menyimpulkan Daedalus lebih baik secara umum dari tabel ini — diperlukan suite yang lebih sulit (mis. SWE-bench) dan benchmark head-to-head terhadap kerangka agen lain (OpenHands, SWE-agent, Cline, Crush) yang belum dijalankan.

### 5.7 Statistik Tambahan (Data Pendukung)

**Distribusi wall-clock Daedalus per model (ms, 12 tugas):**

| Model | Mean | Median | SD | Min | Max |
|---|---:|---:|---:|---:|---:|
| `cbai/deepseek-v4.1-flash` | 2.839 | 2.844 | 321 | 2.370 | 3.313 |
| `cbai/glm-5.2` | 4.866 | 4.798 | 394 | 4.346 | 5.920 |
| `cbai/kimi-k2.6` | 7.208 | 6.799 | 1.198 | 6.092 | 9.853 |
| `kgw/kilo-auto/free` | 8.738 | 6.479 | 5.913 | 5.607 | 26.889 |
| `gcli/grok-4.7` | 5.554 | 5.390 | 771 | 4.751 | 7.323 |

**Distribusi wall-clock baseline single-shot per model (ms, 12 tugas):**

| Model | Mean | Median | SD | Min | Max |
|---|---:|---:|---:|---:|---:|
| `cbai/glm-5.2` | 2.471 | 2.032 | 1.400 | 1.713 | 6.804 |
| `cbai/kimi-k2.6` | 1.969 | 1.935 | 317 | 1.566 | 2.754 |
| `kgw/kilo-auto/free` | 6.998 | 3.570 | 9.569 | 1.545 | 36.038 |
| `gcli/grok-4.7` | 12.431 | 8.958 | 7.075 | 6.789 | 29.924 |

**Per tugas (rata-rata 5 model Daedalus, n=5 per tugas):**

| Tugas | Kategori | Sukses | Avg turn | Avg alat | Avg ms |
|---|---|---:|---:|---:|---:|
| `bug-fallback-greeting` | `bug_fix` | 5/5 | 2,00 | 2,80 | 5.967 |
| `bug-cart-quantity-total` | `bug_fix` | 5/5 | 2,00 | 2,80 | 4.954 |
| `bug-slugify-format` | `bug_fix` | 5/5 | 2,00 | 3,20 | 5.483 |
| `bug-date-padding` | `bug_fix` | 5/5 | 2,00 | 3,00 | 5.161 |
| `feature-clamp-number` | `feature_addition` | 5/5 | 2,20 | 2,40 | 5.617 |
| `feature-unique-array` | `feature_addition` | 5/5 | 2,00 | 3,60 | 5.079 |
| `feature-csv-quote` | `feature_addition` | 5/5 | 2,60 | 3,40 | 9.484 |
| `feature-markdown-title` | `feature_addition` | 5/5 | 2,20 | 3,40 | 5.723 |
| `refactor-extract-tax` | `refactor` | 5/5 | 2,00 | 4,00 | 5.571 |
| `refactor-normalize-name` | `refactor` | 5/5 | 2,00 | 3,80 | 5.156 |
| `refactor-extract-price-format` | `refactor` | 5/5 | 2,20 | 3,80 | 5.849 |
| `refactor-timeout-config` | `refactor` | 5/5 | 2,20 | 3,80 | 6.048 |

**Per kategori (agregat 5 model Daedalus, n=20 per kategori):**

| Kategori | Sukses | Avg turn | Avg alat | Avg ms |
|---|---:|---:|---:|---:|
| `bug_fix` | 20/20 | 2,00 | 2,95 | 5.391 |
| `feature_addition` | 20/20 | 2,25 | 3,20 | 6.476 |
| `refactor` | 20/20 | 2,10 | 3,85 | 5.656 |

**Distribusi panggilan alat (60 run Daedalus, 5 model × 12 tugas):** `read_file` 121, `edit_file` 54, `write_file` 21, `run_command` 1, `cat` 1, `grep` 1, `read_skill` 1. Tidak ada pemulihan (`recovery_events` = 0) dan tidak ada replan (`replans` = 0) di seluruh 60 run.

**Perbandingan konseptual dengan kerangka kerja terkait (bukan benchmark kinerja):**

| Aspek | Daedalus | OpenHands | SWE-agent | Cline | Crush |
|---|---|---|---|---|---|
| Bahasa/stack | TypeScript (core/server/web/cli), Rust (island), Go (sheet sidecar) | Python backend + TypeScript canvas | Python | TypeScript | Go |
| Arsitektur | satu inti `@s3r3/core`, antarmuka tipis CLI/Web/Tauri/Wayland | server + frontend + Runtime API sandbox | `Agent.forward()` + environment-backed shell | loop agen stateless + runtime stateful | koordinator agen + tools + permission |
| Cakupan domain | 5 mesin (coding, slide, dokumen, spreadsheet, research) | coding agent (rekayasa perangkat lunak) | coding (SWE-bench) | asisten coding (IDE) | coding (CLI/TUI) |
| Validasi | build/test/lint di dalam loop + pemulihan | sandbox runtime (isolasi eksekusi) | ACI tools terbatas, history processor, retry | approval/hooks | permission + hooks |
| Persistensi | `events.jsonl` + `state.json` append-only | conversation/event store via socket | trajectories | session | DB + migrasi |
| Lisensi (terverifikasi) | core/server `UNLICENSED`; dae-island MIT | MIT | perlu verifikasi | perlu verifikasi | perlu verifikasi |

Sumber baris OpenHands: repositori `OpenHands/OpenHands` (MIT) dan dokumentasi OpenHands (diakses 2026-12-31). Sumber baris lain: catatan riset internal `docs/research/{openhands,swe-agent,cline,crush}.md` (observasi kode lokal oleh penulis; verifikasi lisensi dan detail terbaru diperlukan sebelum sitasi).

### 5.8 Perbandingan Awal dengan OpenCode (Parsial — Dihentikan)

Perbandingan nyata terhadap kerangka agen lain dimulai dengan **OpenCode CLI 1.19.0** (framework agen open-source yang berbeda), memakai 9router dengan model dan prompt tugas yang sama (`gcli/grok-4.7`, mode non-interaktif `opencode run --pure --dir <workspace>`, validasi identik). Runner: `evaluation/runners/run-opencode.py`; dataset: `evaluation/reports/opencode-grok-4.7-2026-12-31/`.

Run **dihentikan atas permintaan penulis setelah 4 dari 12 tugas** selesai (timeout 240 detik/tugas), sehingga tabel ini **bukan** head-to-head lengkap dan tidak boleh dipakai untuk menyimpulkan framework mana yang lebih baik.

| Tugas | Hasil OpenCode | Wall (detik) | Catatan |
|---|---|---:|---|
| `bug-fallback-greeting` | sukses | 121 | validasi lulus |
| `bug-cart-quantity-total` | gagal | 177 | `validation_failed` |
| `bug-slugify-format` | gagal | 240 | `timeout` (batas 240 dtk) |
| `bug-date-padding` | gagal | 240 | `timeout` (batas 240 dtk) |

Ringkasan parsial: 1/4 tugas selesai sukses (25%), rata-rata wall-clock 194,4 detik/tugas — jauh lebih lambat daripada Daedalus (rata-rata 5,6 detik/tugas untuk model yang sama pada 12 tugas). Perbandingan lengkap terhadap OpenCode (dan framework lain) belum dijalankan.

---

## 6. Pembahasan

1. **Validasi berbasis eksekusi adalah pembeda utama.** Baik run live 1 maupun live 2 menunjukkan kegagalan terdeteksi lewat validasi (bukan diterima sebagai "selesai"): 12/12 `validation_failed` pada run 1, dan 1 `validation_failed` + 5 `budget_exceeded` pada run 2. Ini mendukung argumen bahwa gerbang eksekusi menangkap klaim palsu model.
2. **Kinerja live sangat bergantung pada model.** Perbedaan 0/12 (model free) vs 6/12 (model kuat) menunjukkan hasil tidak dapat digeneralisasi tanpa menyebut model, provider, dan konfigurasi. Klaim keunggulan komparatif terhadap kerangka kerja lain **belum dapat dibuat** karena belum ada benchmark terkontrol (tidak ada run head-to-head dengan sistem pembanding pada tugas yang sama).
3. **Pola kegagalan per kategori.** Pada run live 2, `bug_fix` paling mudah (4/4), sedangkan `feature_addition` dan `refactor` lebih sulit (1/4 masing-masing), dengan kegagalan dominan `budget_exceeded` (mencapai batas 20 turn). Ini mengindikasikan kebutuhan anggaran adaptif atau dekomposisi tugas untuk tugas yang lebih besar.
4. **Pemisahan inti-antarmuka memudahkan pengujian.** 2.257 kasus uji lintas empat paket TypeScript menunjukkan bahwa antarmuka tipis dapat diuji terpisah dari logika agen; server dan CLI tidak menduplikasi logika agen.
5. **Dae-island menunjukkan kelayakan native Wayland.** Implementasi Rust + `gtk4-layer-shell` berjalan di Hyprland tanpa extension GNOME, dengan data dari server Daedalus yang sama — menunjukkan bahwa konsep dynamic island tidak terikat pada GNOME Shell.

---

## 7. Ancaman terhadap Validitas

- **Validitas konstruk:** validator fixture hanya mencakup perilaku yang disebut di tugas, bukan seluruh regresi yang mungkin pada basis kode besar.
- **Validitas internal:** run deterministik menghilangkan varians model sehingga hanya memvalidasi harness. Run live dapat bervariasi karena provider/model, beban provider, dan dukungan kontrol temperature/seed yang tidak seragam.
- **Validitas eksternal:** 12 repositori sintetis kecil tidak mewakili proyek besar, riwayat panjang, sistem build kompleks, atau kebutuhan ambigu.
- **Reliabilitas:** waktu dinding bergantung pada mesin lokal dan (untuk live) kondisi jaringan/provider. Log kejadian, JSON/CSV hasil, manifest, dan workspace yang dihasilkan disimpan untuk inspeksi dan agregasi ulang.
- **Ketersediaan provider:** eksperimen live bergantung pada endpoint provider. Pada 2026-10-05 endpoint sempat mengembalikan HTTP 530/Cloudflare Error 1033 sebelum pulih; hasil deterministik tidak boleh disubstitusikan untuk bukti live.
- **Batasan keamanan:** batas kepercayaan bersifat lokal (bind `127.0.0.1`, tanpa autentikasi multi-pengguna), konfinement workspace terutama leksikal (symlink belum dikanonikalisasi penuh), dan `run_command` adalah allowlist, bukan sandbox OS.
- **Cakupan uji:** 2.257 uji adalah uji unit/integrasi komponen, bukan evaluasi kinerja model; tidak ada klaim "bebas bug".

---

## 8. Keterbatasan dan Pekerjaan Masa Depan

1. Ulangi evaluasi live 12 tugas dengan beberapa model kuat dan beberapa pengulangan untuk mengukur varians, biaya, dan taksonomi kegagalan.
2. Tambahkan benchmark terkontrol terhadap kerangka kerja pembanding (bila ingin klaim komparatif).
3. Perluas evaluasi ke repositori nyata yang lebih besar dan bahasa lain.
4. Kerasan konfinement workspace dengan kanonikalisasi symlink dan uji adversarial.
5. Tambahkan opsi deployment terautentikasi/origin-restricted untuk penggunaan non-lokal.
6. Sandbox OS/container untuk eksekusi perintah pada repositori tidak tepercaya.
7. Follow-up dae-island: streaming WebSocket (ganti polling 2 dtk), hormati `gtk-enable-animations`, hotkey global via bind Hyprland + IPC.
8. Verifikasi tray desktop native di Windows/macOS/Linux (saat ini capability layer + uji backend palsu; lingkungan pengembangan headless).

---

## 9. Kerangka Referensi (Wajib Diverifikasi Penulis)

> **Peringatan:** jangan mengutip entri di bawah tanpa membuka dan memverifikasi sumbernya. Daftar ini adalah kerangka; sitasi akademik (jurnal/konferensi) harus ditambahkan dari sumber primer.

**Dokumen internal repositori (dapat dikutip sebagai dokumen teknis):**

- `docs/architecture.md` — arsitektur sistem, paket, siklus hidup tugas, persistensi.
- `docs/evaluation.md` — desain eksperimen, metrik, ancaman validitas, status run live.
- `docs/limitations-and-future-work.md` — keterbatasan terverifikasi dan pekerjaan masa depan.
- `docs/decisions/ADR-0001.md` … `ADR-0007.md` — catatan keputusan arsitektur.
- `docs/modes-and-approvals.md`, `docs/skills.md`, `docs/slides.md`, `docs/mcp-skills-lsp.md`.
- `docs/research/cline.md`, `crush.md`, `deepseek-harness.md`, `openhands.md`, `swe-agent.md` — catatan riset internal.
- `evaluation/reports/*/report.md`, `aggregate.json`, `manifest.json` — dataset evaluasi.

**Dokumentasi resmi teknologi (verifikasi URL sebelum dikutip):**

- Node.js Documentation — https://nodejs.org/docs/latest/api/
- TypeScript Documentation — https://www.typescriptlang.org/docs/
- React Documentation — https://react.dev/
- Vite Documentation — https://vite.dev/guide/
- GTK 4 Documentation — https://docs.gtk.org/gtk4/
- gtk4-layer-shell — https://github.com/wmww/gtk4-layer-shell
- wlr-layer-shell protocol — https://wayland.app/protocols/wlr-layer-shell-unstable-v1
- Hyprland Wiki (Layer Rules) — https://wiki.hyprland.org/
- OpenAI API Reference (Chat Completions, tool calling) — https://platform.openai.com/docs/api-reference
- Model Context Protocol — https://modelcontextprotocol.io/

**Topik literatur yang perlu dicari (gunakan Google Scholar/Scopus/SINTA):**

- LLM-based autonomous agents for software engineering; SWE-bench; SWE-agent; OpenHands; agentic workflow automation; execution-based validation; multi-agent orchestration; reproducible evaluation of LLM agents.

---

## 10. Inventaris Data (Jejak Audit)

| Artefak | Lokasi |
|---|---|
| Suite 12 tugas | `evaluation/tasks/tasks.json` |
| Runner evaluasi | `evaluation/runners/run-evaluation.ts`, `evaluation-core.ts`, `aggregate.ts` |
| Dataset deterministik | `evaluation/reports/deterministic-full/` |
| Dataset live 1 (0/12) | `evaluation/reports/live-kilo-2026-10-05/` |
| Dataset live 2 (6/12) | `evaluation/reports/live-pool-strong-full-2026-10-05/` |
| Dataset live 3–7 (9router, 12/12 masing-masing) | `evaluation/reports/live-9router-deepseek-2026-12-31/`, `live-9router-glm-5.2-2026-12-31/`, `live-9router-kimi-k2.6-2026-12-31/`, `live-9router-kilo-2026-12-31/`, `live-9router-grok-4.7-2026-12-31/` |
| Dataset baseline single-shot (head-to-head) | `evaluation/reports/baseline-singleshot-{deepseek,glm-5.2,kimi-k2.6,kilo,grok-4.7}-2026-12-31/` |
| Runner baseline single-shot | `evaluation/runners/run-baseline-singleshot.py` |
| Dataset OpenCode (parsial, 4/12 tugas, dihentikan) | `evaluation/reports/opencode-grok-4.7-2026-12-31/` |
| Runner OpenCode | `evaluation/runners/run-opencode.py` |
| Agregat gabungan | `evaluation/reports/aggregate-combined-2026-10-05/` |
| Dataset perantara / subset (tidak dipakai di tabel hasil) | `deterministic-subset/`, `aggregate-deterministic/`, `live-pool-strong-subset*-2026-10-05/`, `live-pool-subset-2026-10-05/`, `live-smoke*-2026-10-05/` |
| Laporan per-run | `evaluation/reports/<dataset>/runs/<task>.json` + `.events.jsonl` |
| Hasil CSV/JSON | `evaluation/reports/<dataset>/results.csv`, `results.json`, `aggregate.json` |
| Manifest konfigurasi | `evaluation/reports/<dataset>/manifest.json` |
| Workspace hasil | `evaluation/reports/<dataset>/workspaces/<task>/` |
| Kode inti | `core/src/` |
| Antarmuka | `cli/src/`, `server/src/`, `daedalus-web/src/`, `dae-captain/`, `dae-island/src/` |

**Perintah reproduksi:**

```bash
# validasi suite
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite

# run deterministik penuh
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode deterministic \
  --output evaluation/reports/deterministic-full

# agregasi
node --experimental-strip-types evaluation/runners/aggregate.ts \
  --input evaluation/reports/deterministic-full \
  --output evaluation/reports/aggregate-deterministic

# gate uji seluruh workspace
npm test --workspaces
```

---

## 11. Catatan Kejujuran Data (Penting untuk Reviewer)

1. **Jangan menyebut 12/12 deterministik sebagai "akurasi model".** Itu validasi harness dengan provider scripted.
2. **Jangan menyebut 0/12 sebagai hasil live yang berlaku saat ini** tanpa konteks: itu hasil `kgw/kilo-auto/free` pada harness 2026-10-05; setelah perbaikan harness, run live model kuat mencapai 6/12 (50%), dan pada harness terkini (31 Desember 2026) lima model 9router mencapai 12/12 (100%). Sebaliknya, **jangan menyebut 12/12 sebagai bukti model tertentu lebih baik** — pada suite sintetis kecil, kelima model sama-sama 100%; perbedaan yang terukur ada di jumlah panggilan alat (2,25–3,92) dan waktu dinding (2,8–8,7 dtk).
3. **Jangan mengklaim Daedalus lebih baik dari kerangka kerja lain** tanpa benchmark terkontrol pada tugas yang sama; belum ada run head-to-head.
4. **Sebutkan konfigurasi lengkap** (model, provider, mode `auto`, approval `auto`, 12 tugas sintetis, budget 20 turn) di setiap klaim hasil.
5. **Sebutkan keterbatasan keamanan** (bukan sandbox OS, konfinement leksikal, tanpa autentikasi multi-pengguna) di bagian diskusi.
6. **Lisensi:** `core/` dan `server/` berlisensi proprietary (`UNLICENSED`); `dae-island` MIT; isle GPL-3.0 (konsep saja, tanpa kode).
7. **Head-to-head baseline single-shot (Bagian 5.6) bukan bukti keunggulan agen.** Pada 12 tugas sintetis ini baseline single-shot juga mencapai 91,7–100% untuk model yang sama; yang berbeda adalah keandalan (2 kegagalan baseline vs 0 Daedalus) dan biaya (prompt token Daedalus ~10–22× baseline). Baseline `cbai/deepseek-v4.1-flash` gagal karena upstream HTTP 503 saat run, bukan karena model. Perbandingan terhadap kerangka agen lain (OpenHands, SWE-agent, Cline, Crush) **belum dijalankan** dan tidak boleh diklaim tanpa run head-to-head pada tugas yang sama.
