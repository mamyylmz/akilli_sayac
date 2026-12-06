# AGY Aday Teslim Belgesi (Candidate Handoff)

**Tarih:** 24 Kasım 2026  
**Aday Dalı:** `integration/final-smart-meter-candidate`  
**Rol:** Akıllı Sayaç Birincil Entegrasyon ve Geliştirme Sorumlusu (AGY)  
**Hedef Denetçi:** Bağımsız Kalite Güvence Ajanı (Codex)

---

## 1. Görev Kapsamı (Task Scope)

Bu çalışmanın amacı, ayrışmış Simulink dallarını ve yazılım entegrasyonunu uzlaştırarak tek ve doğrulanmış bir entegrasyon adayı oluşturmaktır:

1. `simulink-d-asamasi` (`91c1cb7`) ve `simulink-veri-aktarimi` (`95d6e4d`) dallarındaki `.slx` modeli ve test ayrışmasını çözmek.
2. Yazılım katmanındaki placeholder röle adaptörünü gerçek dosya tabanlı atomik Simulink röle komut tüketicisiyle değiştirmek.
3. Sözleşme 1.0 standardında 1440 dakikalık tam gün veri paketi üretmek ve yazılım entegrasyonunu doğrulamak.
4. Uçtan uca yazılım entegrasyonunu (SQLite, Fastify API, BigInt fatura, HAN UI) doğrulamak.
5. Tüm röle E2E senaryolarını (A–G) test etmek.
6. Dokümantasyonu güncel duruma uyarlamak ve Codex denetimi için dondurulmuş aday SHA üretmek.

---

## 2. Kaynak Dallar ve Uzlaştırma Stratejisi (Source Branches & Reconciliation)

- **Başlangıç Tabanı:** `feature/software-simulink-integration` (`11604d5`)
- **Simulink Kaynak 1:** `origin/simulink-veri-aktarimi` (`95d6e4d`)
- **Simulink Kaynak 2:** `origin/simulink-d-asamasi` (`91c1cb7`)

### Uzlaştırma Analizi ve Soy Kütüğü (Ancestry):

- İki daldaki `Akilli_Sayac.slx` modellerinin XML ağacı ayrıntılı incelenmiştir.
- Her iki daldaki zero-crossing satürasyon düzeltmelerinin (`ZeroCross: 'off'`) `Sadece_Enduktif` ve `Sadece_Kapasitif` bloklarında özdeş olduğu doğrulanmıştır.
- `95d6e4d` commit'i, `91c1cb7` modelindeki tüm bloklara ek olarak 8 adet HAN Dashboard bloğunu (`Dashboard Scope`, `Lamp1`..`3`, `Display21`..`23`, `Linear Gauge`) içeren tam bir üst kümedir.
- Bu nedenle `Akilli_Sayac.slx` modeli olarak `95d6e4d` sürümü korunmuştur.
- `simulink-d-asamasi` dalı git merge ile adaya birleştirilmiş; böylece `feature/software-simulink-integration`, `origin/simulink-veri-aktarimi` ve `origin/simulink-d-asamasi` dallarının her üçü de adayın doğrudan git atası (ancestor) haline getirilmiştir.
- Test G regresyon dosyaları (`simulink/testler/test_G_kesinti_batarya.m`, `test_G_sonuclari.md`, `test_G_sonuclari.xlsx`) entegre edilmiştir.
- `simulink/testler/tum_testler.m` dosyasında Test G etkinleştirilmiş; A–G arası toplam 195 testlik regresyon paketi uzlaştırılmıştır (A–C 93, D 39, B 23, E 26, F 7, G 7 = 195).

---

## 3. Gerçekleştirilen Geliştirmeler ve Değişen Dosyalar (Changed Files)

### A. Simulink Tarafı:

- `simulink/role_komut_tuketici.m`: MATLAB atomik komut tüketicisi. `role_komutlari/komutlar/*.json` dizinindeki komutları okur, sayaç kimliğini (`SIM-0001`), son kullanma tarihini ve mükerrerlik defterini (`islenen_komutlar.txt`) denetler, `koruma_mantigi.m` kurallarına göre kararı verip `yanitlar/*.json` dizinine atomik taşır.
- `simulink/role_komutlari/`: Komut ve yanıt dizin yapısı (`komutlar/`, `yanitlar/`, `.gitkeep`).
- `simulink/testler/tum_testler.m`: A–G (195 test) tam regresyon koşucusu.
- `simulink/testler/test_G_*`: Test G (kesinti ve batarya) test kodu ve sonuç kayıtları.
- `simulink/README.md`: 195 test, zero-crossing düzeltmesi ve röle protokolü dokümantasyonu.
- `simulink/.gitignore`: Geçici dosyalar ve test çıktıları için güncellendi.

### B. Yazılım / API Tarafı:

- `apps/api/src/simulink-relay.ts`: TypeScript ortamında deterministik komut tüketicisi motoru.
- `apps/api/src/simulator-adapter.ts`: Fastify API'ye bağlanan `FileRelaySimulatorAdapter` (kuyruğa atomik yazma, yanıt doğrulama ve senkronizasyon).
- `apps/api/src/app.ts`: Varsayılan simulator adaptörü olarak `FileRelaySimulatorAdapter` yapılandırması ve `/api/v1/control-commands/:commandId` ile `/api/v1/dashboard` endpoint'lerinde yanıt senkronizasyonu.
- `apps/api/src/database.ts`: `updateCommandResult`, `setMeterState`, in-flight pending komut koruması ve idempotent `completeCommand` desteği.
- `apps/api/src/full-day-generator.ts`: Sözleşme 1.0 standardında 1440 satırlık deterministik sentetik uyumluluk motoru (TypeScript).
- `scripts/simulink-relay-consumer.mjs`: CLI ortamında komut tüketicisi koşucusu.
- `scripts/generate-simulink-export.mjs`: CLI tam gün veri üreticisi.
- `tsconfig.json`: Kök yapılandırmasında composite paket referansları eklendi.

### C. Doğrulama ve Testler:

- `apps/api/src/relay-e2e.test.ts`: 7 adet E2E röle akış testi (A–G, in-flight çakışma testi dahil).
- `apps/api/src/full-day-integration.test.ts`: Sözleşme 1.0 tam gün paketi içe aktarımı, SQLite, API, Dashboard, 15/60 dk kümeleme, BigInt fatura ve adversary testleri.

---

## 4. Sözleşme 1.0 Tam Gün Veri Paketi Kanıtı ve Kökeni (Full-Day Export Evidence & Provenance)

- **Köken (Provenance):** Deterministik sözleşme 1.0 sentetik uyumluluk üreticisi (`akilli_sayac_param.m`, `batarya_mantigi.m`, `koruma_mantigi.m` matematiksel modellerine dayalı). Canlı Simulink model çalıştırması için MATLAB R2026b ortamında `veri_aktar.m` script'i kullanılır.
- **Konum:** `simulink/ciktilar/test/` (Repo temizlik kuralı gereği `.gitignore` ile takip dışıdır)
- **RUN_ID:** `SIM-0001-20261124T000000-A1B2C3D4`
- **Ölçüm Satır Sayısı:** 1440 satır (dakika 0..1439, kesintisiz 24 saat, 27 sütun)
- **Olay Sayısı:** 12 olay (şebeke kesintisi, aşırı güç uyarısı, aşırı güç kesmesi, yeniden bağlantı redleri, yeniden bağlantı kabulü, voltaj anomalileri, kullanıcı kesmesi)
- **Ölçüm CSV Boyutu:** 301.462 bayt (`olcum_1dk_2026-11-24_TEST.csv`)
- **Ölçüm CSV SHA-256:** `fcde7f9f85b2c3e4ccc2781ca5a46aac34b9ebeb3116cfd77fdd7d897206fcd0`
- **Olay CSV Boyutu:** 1.584 bayt (`olaylar_2026-11-24_TEST.csv`)
- **Olay CSV SHA-256:** `8a113b735dee863d066180327ff60b2d42807e5fd5a7251ecc0a771fe81feaff`
- **Metadata:** `meta_2026-11-24_TEST.json` (3.447 bayt; dürüst sentetik uyumluluk etiketi taşır, uydurma MATLAB sürümü veya çalışma süresi içermez)
- **Simulink Kontrolleri:** 8/8 kontrol `gecti = true`.
- **Yazılım İçe Aktarımı:** Fastify API `POST /api/v1/ami/import-file` üzerinden 201 Created ile başarıyla alınmış, SQLite'a yazılmış ve Dashboard API'de görüntülenmiştir.

---

## 5. Röle Uçtan Uca (E2E) Test Kanıtı (Relay E2E Evidence)

`apps/api/src/relay-e2e.test.ts` üzerinden 7/7 senaryo doğrulanmıştır:

- **Senaryo A (Yetkili Enerjisiz Bırakma):** `deenergize` komutu yazıldı -> Tüketici işledi -> `applied` yanıtı atomik yazıldı -> Sayaç `relay_state = deenergized` oldu.
- **Senaryo B (Yetkili Güvenli Yeniden Bağlantı):** `energize` komutu yazıldı -> Şebeke mevcut ve yük < 3800 W -> `applied` yanıtı üretildi -> Sayaç `relay_state = energized` oldu.
- **Senaryo C (Güvenlik Nedeniyle Red):** `energize` komutu yazıldı -> Aşırı yük (4500 W) veya şebeke kesintisi koşulunda -> `rejected` yanıtı üretildi (`OVERLOAD_ACTIVE` / `GRID_UNAVAILABLE`), röle güvenli açık durumda kaldı.
- **Senaryo D (Süresi Geçmiş Komut):** `expiresAt` geçmiş komut -> Tüketici tarafından `rejected` (`EXPIRED_COMMAND`) olarak işaretlendi.
- **Senaryo E (Mükerrer Komut):** Aynı `commandId` ikinci kez geldiğinde `islenen_komutlar.txt` defteri sayesinde ikinci kez röle tetiklenmedi (`duplicate`).
- **Senaryo F (Hatalı/Yanlış Sayaç Komutu):** `SIM-9999` kimlikli komut `METER_MISMATCH` ile reddedildi.
- **Senaryo G (Eşzamanlı Çakışan Komut Koruması):** İlk komut pending durumundayken gelen zıt yönlü komut `CONFLICTING_COMMAND` ile reddedildi (409).

---

## 6. Doğrulama ve Test Sonuçları (Validation Results)

- **Simulink Regresyonu:** historical MATLAB R2026b 195/195 (A–C 93, D 39, B 23, E 26, F 7, G 7 = 195; host ortamında canlı MATLAB kurulu olmadığı için tarihsel regresyon kanıtı olarak korunmuş, candidate MATLAB/Simulink execution not yet independently run).
- **Yazılım Testleri (Vitest):** 7 dosya, 69 test %100 geçti (`./node_modules/.bin/vitest run` — protocol/software tests).
- **TypeScript Typecheck:** `./node_modules/.bin/tsc -b` ve `./node_modules/.bin/tsc -p apps/api/tsconfig.json` (0 hata).
- **ESLint:** `./node_modules/.bin/eslint . --max-warnings 0` (0 hata, 0 uyarı).
- **Prettier:** `node ./node_modules/prettier/bin/prettier.cjs --check .` (Tüm dosyalar formatlı).
- **Web Build:** `./node_modules/.bin/vite build apps/web` (Başarılı, dist üretildi).
- **TCP Smoke:** `node --test apps/api/dist/smoke.tcp.js` (Başarılı).
- **Git Diff:** `git diff --check` (Temiz).

---

## 7. Bilinen Uyarılar ve Kalan Sınırlar (Remaining Limitations)

1. **Host MATLAB Bulunmayışı:** Bu Linux ana makinesinde MATLAB/Simulink kurulu değildir (`which matlab` exit 1). Model dosyaları (`.slx`) ve authoritative model-side implementation (`role_komut_tuketici.m`) statik olarak incelenmiş, Akilli_Sayac/Kesme_Testi blok yolu, Koruma_Mantigi sinyal dinleme ve test kapsamı doğrulanmıştır. Runtime durumu: candidate MATLAB/Simulink execution not yet independently run.
2. **Çevrimdışı / Corepack:** pnpm v12 corepack üzerinden ağ erişimi gerektirdiği için derleme ve test işlemleri yerel `node_modules/.bin` altındaki ikili dosyalarla (`tsc`, `eslint`, `vitest`, `vite`) doğrudan yürütülmüştür.
3. **Fatura Demonstrasyonu:** Fatura hesaplamaları prototip demonstrasyon amaçlıdır; resmi EPDK tarifesi veya reaktif ceza içermez.
4. **Veri Paketi Boyutu:** Üretilen tam gün CSV dosyaları repo boyutunu şişirmemek adına `.gitignore` kapsamında tutulmaktadır.

---

## 8. Codex QA İçin Komutlar ve Denetim Adımları (Codex QA Entry Point)

Codex test ajanı aşağıdaki adımları sırasıyla yürütebilir:

```bash
# 1. Aday dalı kontrol et
git checkout fix/relay-authority-model-input-final

# 2. Tip denetimi
./node_modules/.bin/tsc -b
./node_modules/.bin/tsc -p apps/api/tsconfig.json
./node_modules/.bin/tsc -p apps/web/tsconfig.json

# 3. Kod stili ve format denetimi
./node_modules/.bin/eslint . --max-warnings 0
node ./node_modules/prettier/bin/prettier.cjs --check .

# 4. Tam yazılım test paketi (69 test)
./node_modules/.bin/vitest run

# 5. API ve Web üretim derlemesi
./node_modules/.bin/tsc -p apps/api/tsconfig.json
./node_modules/.bin/vite build apps/web

# 6. TCP smoke testi
node --test apps/api/dist/smoke.tcp.js

# 7. Kanonik tam gün veri üretimini tekrar oluşturma ve doğrulama
node scripts/generate-simulink-export.mjs

# 8. Soy kütüğü kontrolü (üç kaynak dal da ata olmalıdır):
git merge-base --is-ancestor feature/software-simulink-integration HEAD && echo "software ancestor OK"
git merge-base --is-ancestor origin/simulink-veri-aktarimi HEAD && echo "veri-aktarimi ancestor OK"
git merge-base --is-ancestor origin/simulink-d-asamasi HEAD && echo "d-asamasi ancestor OK"
```
