# Akıllı Sayaç Yerel Kurulum ve Doğrulama Rehberi

Bu rehber, Akıllı Sayaç sistemini **Windows 11 + WSL Ubuntu** ortamında sıfırdan çalıştırmak ve uçtan uca doğrulamak için tek kaynak belgedir. WSL ve Windows komutları ayrı verilmiştir.

> **Önemli sınır:** MATLAB/Simulink kurulumu ve lisans aktivasyonu bu proje tarafından otomatik yapılmaz; kullanıcı tarafından Windows üzerinde manuel olarak tamamlanmalıdır.

## 1. Gereksinimler

- **WSL Ubuntu (yazılım / API / SQLite / HAN Web için önerilen ortam):**
  - Node.js **24 LTS** (`>=24 <25`)
  - pnpm **12.21.x** (`>=12 <13`)
  - Git 2.43+
- **Windows 11 (yalnızca gerçek elektriksel Simulink modeli ve MATLAB testleri için):**
  - MATLAB R2026b (veya uyumlu sürüm), Simulink, Simscape, Simscape Electrical — **manuel kurulum ve lisans aktivasyonu gerekir**
- **Karıştırmayın:** Bağımlılıkları yalnızca çalıştığınız ortamda (WSL içinde veya yalnızca Windows'ta) kurun; Windows ve WSL `node_modules` klasörlerini karıştırmayın.

---

## 2. WSL Ubuntu — Kurulum ve Yazılım Doğrulaması (MATLAB Gerektirmez)

Aşağıdaki komutları **WSL Ubuntu terminalinde**, repository kök dizininde (`/home/<kullanici>/projects/akilli_sayac`) çalıştırın:

```bash
cd ~/projects/akilli_sayac
node -v
pnpm -v
pnpm install --frozen-lockfile
```

### `.env` Yapılandırması

Mevcut `.env` dosyanız zaten yapılandırılmışsa **üzerine yazmayın**. İlk kurulumda örnek dosyayı kopyalayın ve rastgele anahtarlar/belirteçler üretin:

```bash
cp .env.example .env
node -e '
const c = require("node:crypto");
console.log("AKILLI_SAYAC_AMI_HMAC_KEY_HEX=" + c.randomBytes(32).toString("hex"));
console.log("AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX=" + c.randomBytes(32).toString("hex"));
console.log("AKILLI_SAYAC_LOCAL_TOKENS_JSON=" + JSON.stringify([
  { actorId: "local-viewer", role: "viewer", token: c.randomBytes(32).toString("hex") },
  { actorId: "local-operator", role: "operator", token: c.randomBytes(32).toString("hex") },
  { actorId: "local-admin", role: "admin", token: c.randomBytes(32).toString("hex") }
]));
'
```

Roller ve kapsamları:

- `viewer`: yalnızca salt okunur izleme (ölçüm, grafik, batarya, olay, mevcut fatura ve tarife okuma).
- `operator`: `viewer` yetkilerine ek olarak yeni sentetik test/AMI import, aktif simülasyon seçimi, kalıcı fatura oluşturma, röle kontrolü ve audit okuma.
- `admin`: `operator` yetkilerine ek olarak tarife oluşturma (`tariff:manage`).

Üretilen değerleri `.env` içine yerleştirin. API sunucusu (`apps/api/dist/server.js`) başlangıçta proje kökündeki `.env` dosyasını otomatik yükler ve `./data/akilli-sayac.sqlite`, `./imports` ile `simulink/role_komutlari` yollarını çalışma dizininden bağımsız olarak proje köküne göre çözer.

### Tam Yazılım Doğrulaması

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm test:smoke:tcp
```

---

## 3. WSL Ubuntu — Uygulamayı Başlatma ve Hazır Fixture ile HAN Doğrulaması

### Sunucuları Başlatma

Tek komutla API ve HAN Web arayüzünü başlatın (veya iki ayrı WSL terminalinde çalıştırın):

```bash
# Seçenek A: Paralel geliştirme modu
pnpm dev

# Seçenek B: İki ayrı terminalde üretim API + dev HAN
# Terminal 1:
pnpm --filter @akilli-sayac/api start
# Terminal 2:
pnpm --filter @akilli-sayac/web dev
```

- API: `http://127.0.0.1:3000`
- HAN Web: `http://127.0.0.1:5173`

> **Tarayıcı adresi uyarısı:** Tarayıcıda **tam olarak `http://127.0.0.1:5173`** adresini açın. `http://localhost:5173` kullanılırsa API CORS denetimi `403 ORIGIN_NOT_ALLOWED` döndürür (`AKILLI_SAYAC_WEB_ORIGINS` varsayılanı `http://127.0.0.1:5173`'tür).

### Hazır Contract 1.0 Fixture İçe Aktarma ve Kontrol

Depodaki MATLAB R2026b kaynaklı kısa fixture paketini (`simulink/ornek_veri/ornek_asiri_guc_*`) `imports/` klasörüne kopyalayın ve içe aktarın:

```bash
mkdir -p imports
cp simulink/ornek_veri/ornek_asiri_guc_meta_TEST.json \
   simulink/ornek_veri/ornek_asiri_guc_olcum_TEST.csv \
   simulink/ornek_veri/ornek_asiri_guc_olaylar_TEST.csv \
   imports/
```

Ardından:

1. Tarayıcıda `http://127.0.0.1:5173` adresini açın.
2. `.env` içindeki `local-operator` token'ını yapıştırıp **Bağlan ve yenile** düğmesine basın.
3. Daha önce içe aktarılmış çalıştırma yoksa **Paketi içe aktar** alanına `ornek_asiri_guc_meta_TEST.json` yazıp içe aktarın (veya WSL'den `curl` ile `POST /api/v1/ami/import-file` çağırın):

```bash
TOKEN="<env-icindeki-operator-token>"
curl -sS -X POST http://127.0.0.1:3000/api/v1/ami/import-file \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"metadataFileName":"ornek_asiri_guc_meta_TEST.json"}'
```

Doğrulama kontrolleri:

- `GET /api/v1/simulation-runs` → `SIM-0001-20261122T183044-E5E0ACFB` (`is_fixture: 1`)
- `GET /api/v1/dashboard?runId=SIM-0001-20261122T183044-E5E0ACFB` → 36 ölçüm, 6 olay, demonstrasyon faturası
- HAN arayüzünde etiket `Sentetik / Sözleşme 1.0 Uyumluluk Verisi` görünür (gerçek fiziksel sayaç değildir).

### İsteğe Bağlı: Sentetik 1440 Dakikalık Uyumluluk Paketi Üretimi

MATLAB olmadan tam günlük Contract 1.0 uyumluluğunu test etmek için sentetik üreticiyi kullanabilirsiniz (bu çıktı **sentetik** veridir, gerçek MATLAB simülasyonu değildir):

```bash
node scripts/generate-simulink-export.mjs --date 2026-12-06 --mode test --output ./imports
```

---

## 4. Windows 11 + MATLAB — Gerçek Simulink Modelini Çalıştırma

Bu adım **yalnızca MATLAB R2026b (Simulink, Simscape, Simscape Electrical) manuel olarak kurulu ve lisanslı olan Windows 11 ortamında** çalıştırılır.

### Windows PowerShell'de Klasör Yolunu Kontrol Etme

WSL içindeki depoya Windows'tan UNC yolu ile veya Windows klonunuzdan erişin:

```powershell
# Örnek UNC yolu (WSL dağıtım adınıza göre kontrol edin):
dir \\wsl$\Ubuntu\home\muhammed\projects\akilli_sayac\simulink
```

### MATLAB Komut Penceresinde Tüm Testleri ve Export'u Çalıştırma

MATLAB'i Windows'ta açın ve **MATLAB Command Window** içinde aşağıdaki komutları çalıştırın:

```matlab
cd('\\wsl$\Ubuntu\home\muhammed\projects\akilli_sayac\simulink')
addpath('testler')

% 1) Tüm model, koruma, batarya, güç kalitesi, talep, kesinti ve röle adaptörü testleri (212 kontrol)
tum_testler

% 2) Gerçek model verisi (normal gün, 1440 dakikalık Contract 1.0 export -> ciktilar/model/)
clear test_senaryo
veri_aktar

% 3) Olaylı gösteri/test günü (1440 satır + olaylar + grafik -> ciktilar/test/)
gosteri_gunu('veri')

% 4) İsteğe bağlı: tek commit'e bağlı tam kabul paketi zip'i
kabul_paketi
```

### Gerçek MATLAB Exportunu API ve HAN'a Aktarma

`veri_aktar` çıktısı `simulink/ciktilar/model/` (veya `gosteri_gunu('veri')` için `simulink/ciktilar/test/`) altına yazılır. Üç dosyayı birlikte `imports/` içine kopyalayın (meta JSON en son taşınmalıdır):

```bash
# WSL Ubuntu terminalinde (örnek tarih 2026-12-06 için):
cp simulink/ciktilar/model/olcum_1dk_2026-12-06.csv \
   simulink/ciktilar/model/olaylar_2026-12-06.csv \
   imports/
cp simulink/ciktilar/model/meta_2026-12-06.json imports/meta_2026-12-06.json.tmp
mv imports/meta_2026-12-06.json.tmp imports/meta_2026-12-06.json
```

Ardından HAN UI'daki **Paketi içe aktar** alanından `meta_2026-12-06.json` dosyasını içe aktarın. HAN arayüzünde etiket **Model Simülasyon Verisi** ve kaynak `Simulink simülasyonu (Akilli_Sayac.slx); gerçek sayaç verisi değildir` olarak görünür (`is_fixture: 0`, 1440 ölçüm).

---

## 5. Canlı Röle Komutu ve Yetkili MATLAB ACK Akışı (WSL + Windows MATLAB)

1. **WSL Ubuntu terminalinde** API üzerinden geçerli bir röle komutu kuyruklayın (`createdAt` yerel saat +03:00'te `00:06–23:54` arasında olmalıdır):

```bash
TOKEN="<env-icindeki-operator-token>"
CMD_ID=$(node -e 'console.log(require("node:crypto").randomUUID())')
NOW_ISO=$(node -e 'console.log(new Date().toISOString())')
EXP_ISO=$(node -e 'console.log(new Date(Date.now() + 120000).toISOString())')

curl -sS -X POST http://127.0.0.1:3000/api/v1/control-commands \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"schemaVersion\":\"1.0.0\",
    \"id\":\"$CMD_ID\",
    \"commandId\":\"$CMD_ID\",
    \"meterId\":\"SIM-0001\",
    \"actorId\":\"local-operator\",
    \"createdAt\":\"$NOW_ISO\",
    \"expiresAt\":\"$EXP_ISO\",
    \"requestedRelayState\":\"deenergized\",
    \"reason\":\"Yerel canli model dogrulamasi\"
  }"
```

Bu çağrı `202` ve `pending` döner; komutu `simulink/role_komutlari/komutlar/<CMD_ID>.json` dosyasına yazar.

2. **Windows MATLAB Command Window'da** `.env` içindeki `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` değerini oturuma tanımlayıp gerçek `Akilli_Sayac.slx` modelini çalıştıran tüketiciyi başlatın:

```matlab
cd('\\wsl$\Ubuntu\home\muhammed\projects\akilli_sayac\simulink')
setenv('AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX', '<env-icindeki-64-hex-anahtar>')
role_komut_tuketici
```

`role_komut_tuketici`, komutu `Kesme_Testi` (`rk_t`/`rk_u`) ve `Baglan_Istegi` (`baglan_t`/`baglan_u`) üzerinden modele enjekte eder; `komut`, `role`, `durum`, `olay` ve `red_maske` sinyallerinin tamamını doğrular, koruma reddi yoksa HMAC-SHA256 imzalı yanıtı `simulink/role_komutlari/yanitlar/<CMD_ID>.json` konumuna yazar.

3. **WSL Ubuntu terminalinde** komut durumunu sorgulayarak API doğrulamasını tetikleyin:

```bash
curl -sS http://127.0.0.1:3000/api/v1/control-commands/$CMD_ID \
  -H "Authorization: Bearer $TOKEN"
```

> **Not:** `scripts/simulink-relay-consumer.mjs` yalnızca MATLAB olmayan yazılım testleri için imzasız emülatördür; üretim yapılandırmasında (`AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` aktifken) komutları `applied` durumuna geçiremez.

---

## 6. CMD / Terminal Üzerinden Bağımsız Viewer Simülasyon Kontrolü

API sunucusu ve HAN Web arayüzü çalışırken, **Windows CMD** veya **WSL/Linux** terminalinden yalnızca Viewer kapsamını güncelleyen CLI komutlarını kullanabilirsiniz (Operator/Admin ekranlarındaki aktif simülasyon etkilenmez; `.env` içindeki `admin` belirteci otomatik kullanılır):

```cmd
pnpm viewer:scenarios
pnpm viewer:status
pnpm viewer:run demonstration
pnpm viewer:run overload_protection
pnpm viewer:run grid_outage_voltage
pnpm viewer:run normal_day
```

Birden fazla `admin` kaydı varsa açık seçim için `AKILLI_SAYAC_VIEWER_CLI_ACTOR_ID` ortam değişkenini veya `--actor <actorId>` bayrağını kullanın. Tarayıcıdaki Viewer oturumu yeni çalıştırmayı otomatik olarak yaklaşık 2,5 saniye içinde yeniler.
