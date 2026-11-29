# 0004 — Durum geçişleri: koşullu güncelleme, sahiplik ve deploy kilidi

- Durum: Kabul edildi
- Tarih: 2026-11-29
- Faz: 1

## Bağlam

Bir build'in durumunu birden fazla taraf değiştiriyor:

- API, yeni push gelince kuyruktaki build'i iptal ediyor (1.2).
- Worker build'i alıp adım adım ilerletiyor.
- Başka bir worker'daki reaper, heartbeat'i duran build'i `failed` yapıyor.
- BullMQ aynı işi iki kez verebiliyor (stalled job).

Bu taraflar aynı satır üzerinde aynı anda karar verebiliyor. ROADMAP Bölüm 8 geçişlerin sahiplerini ve yarış senaryolarını tanımlıyor; 1.3'te bunun kodda nasıl uygulanacağına karar vermek gerekiyordu.

## Karar

- **Her geçiş tek bir koşullu `UPDATE`.** Biçimi `UPDATE builds SET status = <yeni> … WHERE id = $1 AND status = <beklenen> RETURNING id`. Satır dönmezse geçiş kaybedilmiştir: başka biri durumu önce değiştirmiş demektir. Çağıran taraf o build'e bir daha dokunmaz (`OwnershipLost` → sonuç `lost`). Kod: `apps/worker/src/pipeline/transitions.ts`.
- **Claim** `queued → cloning` geçişidir. `started_at` ve `heartbeat_at` aynı ifadede yazılıyor. Böylece worker ilk heartbeat'ten önce ölse bile reaper build'i görüyor (Faz 0 notu). Claim 0 satır dönerse iş sessizce bitiyor: build iptal edilmiştir (senaryo 1) ya da başka bir worker almıştır (senaryo 5 ve 6).
- **Hata ve iptal de koşullu.** `failBuild` ve `cancelBuild`, worker'ın o an bildiği aşamayı (`status = <aşama>`) şart koşuyor. `failed_stage` bu aşamayla doluyor. Reaper aynı işi tek ifadede yapıyor: `SET failed_stage = status`, çünkü SET'in sağ tarafı eski satırı görüyor.
- **Birlikte değişmesi gerekenler tek transaction'da.**
  - `pushing → deploying` + `image_ref` + `pending` deployment.
  - `deploying → succeeded` + eski aktif deployment'ın `superseded` olması + yenisinin `active` olması.
  - `deploying` aşamasında hata + `pending` deployment'ın `failed` olması.

  "En fazla bir aktif deployment" kuralını kısmi unique index garanti ediyor. Bu yüzden önce eski deployment `superseded` yapılıyor, sonra yenisi `active`.
- **Heartbeat de bir sahiplik testi.** Heartbeat güncellemesi 0 satır dönerse build başka biri tarafından bitirilmiş demektir (çoğunlukla reaper). Worker alt süreçleri durduruyor ve satıra yazmıyor. `deploying` aşamasında deployer'ın sinyali de tetikleniyor: sahibi olmadığı bir build için konteyner başlatmamalı ya da trafiği çevirmemeli. Sonuç kaydedildikten sonra gelen geç bir heartbeat cevabı yok sayılıyor.
- **`deploying` iptal edilmiyor ve zaman aşımına uğramıyor.** Bu aşamaya girmeden hemen önce iptal bayrağı ve zaman aşımı son kez kontrol ediliyor, sonra zamanlayıcılar durduruluyor. Bundan sonra gelen iptal ya da zaman aşımı (ör. yolda olan bir bayrak sorgusunun geç cevabı) yok sayılıyor; deploy'u yalnızca kapanış ve sahiplik kaybı durdurabiliyor. Trafik geçişinin yarısında durmak, yarım kalmış bir durum bırakırdı (Bölüm 8).
- **Deploy kilidi** (uygulama başına Postgres advisory lock) ve eskime kontrolü (senaryo 3 ve 4) 1.5'te `DockerDeployer` ile birlikte geliyor. Karar Bölüm 8'deki gibi: advisory lock, çünkü bağlantı koparsa kilit kendiliğinden düşüyor ve Redis'e ek bir bağımlılık gerekmiyor. 1.3'te pipeline `Deployer.deploy()`'u çağırıp sonucu işliyor; gerçek deployer gelene kadar `DockerDeployer` açık bir mesajla hata veriyor.

## Elenen alternatifler

- **`SELECT … FOR UPDATE` ile kilitleyip sonra güncellemek:** İki sorgu ve uzun süre tutulan bir satır kilidi demek. Build dakikalarca sürüyor ve kilidi bu kadar tutmak mümkün değil. Koşullu UPDATE aynı garantiyi tek ifadede, kilitsiz veriyor.
- **Redis'te dağıtık kilit (Redlock vb.):** Gerçeğin kaynağı Postgres. İkinci bir sistemde tutulan kilit, Redis kaybolunca ya da süresi dolunca DB ile çelişebilir.
- **Sürüm sütunu ile iyimser kilitleme:** Durum alanı zaten sürüm gibi davranıyor. Geçişler doğrusal olduğu için beklenen durum hangi adımda olduğumuzu tek başına söylüyor; ek sütun gerekmiyor.
- **Reaper'ın kaybolan build'i "devralması":** Yarım kalan bir `docker build`'e başka bir süreç bağlanamaz. Deneme sayısı 1 olduğu için (ADR-0005) build `failed ("worker lost")` oluyor ve kullanıcı yeniden tetikliyor.

## Sonuçlar

- Yarışların kazananını veritabanı belirliyor. Worker kodundaki bir hata bir build'i iki kez ilerletemiyor, iki aktif deployment oluşturamıyor.
- Her geçiş testle doğrulanıyor:
  - eşzamanlı iki claim'den yalnızca biri kazanıyor,
  - yanlış aşamadan geçiş 0 satır dönüyor,
  - reaper'ın bitirdiği build'e worker dokunmuyor,
  - deploy hatasında eski deployment aktif kalıyor

  (`transitions.test.ts`, `run-build.test.ts`).
- **1.5'e devredenler (1.3 incelemesi):**
  - Silinmekte olan (`deleting`) bir uygulamanın çalışan build'i durdurulmuyor; worker uygulamanın durumuna yalnızca claim'de bakıyor. Build deploy'a ilerleyip `cleanup-app`'ten sonra konteyner başlatabilir. 1.5'te `startDeploy`'un `WHERE`'ine "uygulama `active`" koşulu (`EXISTS`) eklenmeli, ya da DELETE çalışan build'lere iptal bayrağı yazmalı.
  - Advisory lock gelene kadar aynı uygulamanın iki `finishDeploy`'u çakışırsa ikincisi kısmi unique index'e takılıp "Internal error" ile düşüyor. Veri bozulmuyor; kilit 1.5'te bunu çözüyor.
  - Deployer, sinyal (kapanış ya da sahiplik kaybı) geldiğinde eski sürümün ayakta kalmasını ve yarım konteynerin temizlenmesini garanti etmeli.
- **Kırılgan nokta:** Yeni bir geçiş eklenirken beklenen durum `WHERE`'e yazılmazsa koruma kaybolur. Her geçiş bu dosyada toplanıyor, başka yerde `builds.status` yazılmıyor (API'nin `queued → cancelled` geçişi hariç).
