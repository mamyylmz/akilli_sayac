# Simulink Röle Komut Protokolü

## Güncel Durum ve Güven Sınırı (Trust Boundary)

Yazılım katmanı ve Simulink modeli arasındaki iki yönlü röle komut değişimi atomik dosya aktarımı ve **HMAC-SHA256 yetkili onay mekanizması** ile tanımlanmıştır.

### Güven Sınırı Tanımı

1. **Yazılım Tarafı**: Komut `POST /api/v1/control-commands` ile alınır, doğrulanır, veritabanına `pending` olarak kaydedilir ve proje kökündeki `simulink/role_komutlari/komutlar/<commandId>.json` konumuna atomik yazılır.
2. **Yetkili Model Çalıştırması (Authoritative Model)**: MATLAB/Simulink ortamında `simulink/role_komut_tuketici.m`, komutu `Akilli_Sayac.slx` içindeki `Kesme_Testi` (`Lookup_n-D`: `rk_t`/`rk_u` → `Role_Komut`) ve `energized` istekleri için `Baglan_Istegi` (`baglan_t`/`baglan_u`) bloklarına enjekte eder; `komut`, `role`, `durum`, `olay` ve `red_maske` sinyallerinin tamamını modelden okur (fail-closed) ve yalnızca geçerli `red_maske == 0` ile `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` anahtarı mevcutken `applied` yanıtını HMAC-SHA256 ile imzalayıp `simulink/role_komutlari/yanitlar/<commandId>.json` konumuna UTF-8 atomik yazar. (Klasik kabul test betiği `simulink/role_adaptoru.m` ise MATLAB tarafında `role_komut/` klasöründe imzasız H testleri için kullanılır.)
3. **Yazılım Onay Doğrulaması**: Yazılım adaptörü (`FileRelaySimulatorAdapter.syncCommand`) ancak ve ancak 12 güvenlik kuralı (şema, HMAC imzası, komut kimliği, sayaç kimliği, talep edilen durum, süre aşımı, terminal durum vb.) sağlandığında komutu `pending -> applied` (veya `rejected`) geçişine tabi tutar.
4. **Test Emülatörü Sınırı**: Node.js tabanlı emülatörler (`scripts/simulink-relay-consumer.mjs` / `apps/api/src/simulink-relay.ts`) yalnızca yerel yazılım testleri ve protokol doğrulamaları içindir. Üretim ortamında yetkili model anahtarına sahip değildir ve emülatör yanıtları üretim yapılandırmasında `applied` durumuna geçiş sağlayamaz.

---

## Yazılım İstek Formatı (`komutlar/<commandId>.json`)

```json
{
  "schemaVersion": "1.0.0",
  "id": "4b62dc1e-1a67-4cc9-a32c-8cf167295830",
  "commandId": "4b62dc1e-1a67-4cc9-a32c-8cf167295830",
  "meterId": "SIM-0001",
  "actorId": "operator-1",
  "createdAt": "2026-11-24T12:00:00+03:00",
  "expiresAt": "2026-11-24T12:01:00+03:00",
  "requestedRelayState": "deenergized",
  "reason": "Yetkili yerel kullanıcı isteği"
}
```

---

## Yetkili Simulink Yanıt Formatı (`yanitlar/<commandId>.json`)

Yetkili yanıt, komuta kriptografik olarak bağlı `envelope` ve `signatureBase64` içerir:

```json
{
  "schemaVersion": "1.0.0",
  "id": "4b62dc1e-1a67-4cc9-a32c-8cf167295830",
  "commandId": "4b62dc1e-1a67-4cc9-a32c-8cf167295830",
  "meterId": "SIM-0001",
  "completedAt": "2026-11-24T12:00:04+03:00",
  "status": "applied",
  "outcome": "applied",
  "relayState": "deenergized",
  "code": "APPLIED",
  "message": "Simulink koruma mantığı komutu uyguladı: röle açıldı (enerji kesildi)",
  "envelope": {
    "acknowledgedAt": "2026-11-24T12:00:04+03:00",
    "actorId": "operator-1",
    "code": "APPLIED",
    "commandId": "4b62dc1e-1a67-4cc9-a32c-8cf167295830",
    "expiresAt": "2026-11-24T12:01:00+03:00",
    "message": "Simulink koruma mantığı komutu uyguladı: röle açıldı (enerji kesildi)",
    "meterId": "SIM-0001",
    "requestedRelayState": "deenergized",
    "resultingRelayState": "deenergized",
    "schemaVersion": "1.0.0",
    "status": "applied"
  },
  "algorithm": "HMAC-SHA256",
  "signatureBase64": "G5zW7vK8p...=="
}
```

---

## 12 Adımlı Yetkili Onay Doğrulaması

`pending -> applied` geçişi öncesinde `FileRelaySimulatorAdapter` şu denetimleri zorunlu kılar:

1. **Şema Doğrulaması**: `envelope` Zod şemasına (`relayAcknowledgementEnvelopeSchema`) tam uymalıdır.
2. **HMAC Doğrulaması**: `signatureBase64`, yapılandırılmış `AKILLI_SAYAC_RELAY_ACK_HMAC_KEY_HEX` anahtarı ile kanonik JSON üzerinden doğrulanmalıdır.
3. **Komut Varlığı**: Komut veritabanında mevcut olmalıdır.
4. **Pending Durumu**: Komut halen `pending` durumunda olmalıdır.
5. **Komut Kimliği Eşleşmesi**: Yanıttaki `commandId` dosya adı ve kayıtlı komut ile birebir eşleşmelidir.
6. **Sayaç Kimliği Eşleşmesi**: Yanıttaki `meterId` kayıtlı sayaç (`SIM-0001`) ile birebir eşleşmelidir.
7. **Aktör Kimliği Eşleşmesi**: Yanıttaki `actorId` komutu veren aktör kimliği ile birebir eşleşmelidir.
8. **İstenen Durum Eşleşmesi**: `requestedRelayState`, komutun orijinal isteği ile eşleşmelidir.
9. **Sona Erme Zamanı Eşleşmesi**: Yanıttaki `expiresAt`, komutun orijinal sona erme zamanı ile eşleşmelidir.
10. **Sync Anında Süre Denetimi**: Senkronizasyon anında geçerli zaman (`syncTime`), komutun `expiresAt` zamanını aşmamış olmalıdır (`backendSyncTime < command.expiresAt`).
11. **Onay Zamanı Geçerliliği ve Sırası (Temporal Matrix)**: `command.createdAt <= acknowledgement.acknowledgedAt <= command.expiresAt` kuralı zorunludur; komut oluşturulma zamanından önceki onaylar (`acknowledgedAt < createdAt`) reddedilir ve süresi geçmiş onaylar kabul edilmez.
12. **Sonuç Durumu Geçerliliği**: Uygulandı durumunda `resultingRelayState` geçerli ve istenen duruma eşit olmalıdır. Model koruma reddi durumunda asla sahte `applied energized` üretilemez, güvenli `rejected deenergized` üretilir.
13. **Terminal Durum**: Yanıt durumu `applied` veya `rejected` olmalıdır.
14. **Mükerrer Tüketim Engeli**: Daha önce işlenmiş komutlar tekrar uygulanamaz (idempotent).
15. **Yetkili Model Kanalı**: Yanıt yapılandırılmış yetkili kanal anahtarı ile doğrulanmalıdır. Node emülatörü yetkisizdir ve imza üretemez.

---

## Durum Anlamları

| Durum       | Anlam                                                                        |
| ----------- | ---------------------------------------------------------------------------- |
| `accepted`  | Yazılım doğruladı ve kuyruğa aldı; model henüz işlemedi.                     |
| `pending`   | Model onayı bekleniyor; röle henüz uygulanmış sayılmaz.                      |
| `applied`   | Model komutu uyguladı ve yetkili HMAC ile onayladı; röle durumu güncellendi. |
| `rejected`  | Güvenlik/koruma koşulları sağlanamadı; röle güvenli durumda kaldı.           |
| `duplicate` | Aynı `command_id` daha önce işlendi; ikinci kez röle işlemi yapılmadı.       |
| `expired`   | Komutun `expiresAt` süresi doldu; işlem yapılmadı.                           |

---

## Koruma Önceliği ve Güvenlik Kuralları

Modelin koruma kararı kullanıcı/yazılım isteğinden kesinlikle önceliklidir:

- **Şebeke Kesintisi**: Şebeke yokken (`V < 23 V` veya `gridState == outage`) yeniden bağlantı reddedilir (`GRID_UNAVAILABLE`).
- **Aşırı Yük / Güvenli Güç**: Tahmini yük `P_geri` (3800 W) sınırından yüksekse yeniden bağlantı reddedilir (`OVERLOAD_ACTIVE`).
- **Bekleme Süresi**: Aşırı yük kesmesinden sonra soğuma süresi dolmamışsa yeniden bağlantı reddedilir (`OVERLOAD_ACTIVE`).
- **Voltaj Limitleri**: Şebeke gerilimi nominal bandı dışındaysa yeniden bağlantı engellenir.
- **Atomik Dosya İşlemi**: Kısmi dosya okunmaması için komut ve yanıtlar `.tmp` uzantısıyla yazılıp atomik olarak rename edilir.
