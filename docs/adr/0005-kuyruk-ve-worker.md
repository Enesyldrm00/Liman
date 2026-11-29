# 0005 — Kuyruk: tek deneme, heartbeat, reaper, reconciler

- Durum: Kabul edildi
- Tarih: 2026-11-29
- Faz: 1

## Bağlam

API build'i `queued` olarak yazıyor, commit'ten sonra da `liman-pipeline` kuyruğuna bir iş ekliyor (1.2). Bu iki yazma ayrı sistemlerde: Postgres ve Redis. Aralarında her şey olabilir:

- API commit ile kuyruğa ekleme arasında çökebilir.
- Redis o anda erişilemez olabilir.
- Worker build ortasında ölebilir.
- BullMQ kilidi süresi dolan bir işi ikinci kez verebilir.

ROADMAP Bölüm 9 mekanizmaları sayıyor. 1.3'te bunların nasıl birleşeceğine ve BullMQ'nun hangi özelliklerine güvenileceğine karar vermek gerekiyordu.

## Karar

- **Gerçeğin kaynağı Postgres, Redis yalnızca bir "uyandırma" kanalı.** İşin içinde yalnızca `buildId` var. Worker her şeyi DB'den okuyor ve önce claim yapıyor (ADR-0004). Redis'teki bir iş kaybolsa, çift gelse ya da geç gelse bile sonuç DB'deki koşullu geçişlerle belirleniyor.
- **İş kimliği = build kimliği.** Aynı iş iki kez eklenemiyor. API'nin, reconciler'ın ve BullMQ'nun tekrarları zararsız.
- **Deneme sayısı 1.** Başarısız bir build otomatik tekrar edilmiyor. Çoğu hata (bozuk Dockerfile, kırık commit) deterministik; tekrar sadece kaynak harcar ve logu karıştırır. Kullanıcı yeniden tetikliyor. Tamamlanan ve başarısız olan işlerden son 1000'er tanesi saklanıyor; silinen bir iş zararsız, çünkü API ve reconciler eksik işi aynı kimlikle yeniden ekliyor. `PIPELINE_JOB_OPTIONS` artık `@liman/shared`'da, API ve worker aynı ayarı kullanıyor.
- **Heartbeat:** Çalışan build için 10 saniyede bir `heartbeat_at` güncelleniyor.
- **Reaper:** Worker açılışında ve dakikada bir çalışıyor. Heartbeat'i 60 saniyeden eski olan ve hâlâ `cloning/building/pushing/deploying` aşamasındaki build'ler `failed ("worker lost")` oluyor (senaryo 6). Varsa `pending` deployment'ları da `failed` oluyor. Her worker bu turu çalıştırıyor; koşullu güncelleme sayesinde bunda sakınca yok.
- **Reconciler:** Aynı turda çalışıyor. 30 saniyeden eski `queued` build'lerin işleri yeniden ekleniyor (senaryo 8).
  - İş hâlâ bekliyor ya da çalışıyorsa ekleme etkisiz.
  - İş, build claim edilemeden **başarısız olmuşsa** (ör. işleyici Postgres'e ulaşamadı) `retry` ediliyor.
  - İş **tamamlanmışsa** (ya da durumu bilinmiyorsa) ama build hâlâ `queued`'daysa kaldırılıp yeniden ekleniyor.

  Bu son durumlar gerekli, çünkü aynı kimlikle duran bir iş yeni eklemeyi sessizce yutar. Her build ayrı ele alınıyor: birindeki hata (ör. başka bir worker aynı işi bir an önce `retry` etti) loglanıyor ve turun geri kalanı devam ediyor.
- **İptal:** API, kuyrukta olmayan build'ler için Redis'e `liman:build:<id>:cancel` yazıyor (TTL 1 saat). Worker bu anahtara adım aralarında ve uzun adımlarda saniyede bir bakıyor. Görünce `AbortController` tetikleniyor ve alt sürecin **bütün süreç grubu** öldürülüyor: önce SIGTERM, 5 saniye sonra SIGKILL. `git fetch` ve `docker build` kendi yardımcı süreçlerini başlatıyor; yalnızca ebeveyni öldürmek onları çalışır bırakırdı.
- **Zaman aşımı:** Clone, build ve push için toplam `BUILD_TIMEOUT_SECONDS` (varsayılan 600). Aşılırsa iptal mekanizması kullanılıyor ve build `failed`, mesajı "timeout: …" oluyor. Deploy bu süreye dahil değil.
- **Düzgün kapanış:** SIGTERM gelince `worker.close()` hemen başlıyor: yeni iş alınmıyor ve 30 saniyelik süre o anda başlıyor. Bakım döngüsü aynı anda duruyor, süren bir prune iptal ediliyor. Prune kendi zincirinde çalıştığı için reaper ve reconciler turlarını da hiç bekletmiyor. 30 saniye dolunca her build'in dinlediği kapanış sinyali tetikleniyor ve build'ler `failed ("worker shutdown")` olarak kaydediliyor. Bağlantılar bundan sonra kapanıyor.
- **Kapanışta `deploying`.** Bölüm 8 "deploying iptal edilemez, tamamlanır", Bölüm 9 "30 saniye sonra failed" diyor. İkisi kapanışta çakışıyor ve Bölüm 9 seçildi: süre dolunca deployer'ın sinyali de tetikleniyor ve build `failed (deploying)` oluyor. Süreç zaten bitmek üzere; kaydetmeden ölmektense kaydedip bitmek daha iyi. Karşılığında 1.5'teki deployer şunu garanti etmeli: sinyal gelince eski sürüm ayakta kalır ve yarım bıraktığı konteyner temizlenir.
- **Redis bir kesinti nedeni değil.** İptal bayrağı okunamazsa (adım arasında ya da saniyelik kontrolde) uyarı loglanıyor ve build sürüyor; bir sonraki kontrolde bayrak görülür.
- **1.5'e kadar `cleanup-app` ve `deploy` işleri** "1.5'te geliyor" hatasıyla `failed` oluyor. API'deki DELETE tekrarı başarısız işi zaten `retry` ediyor (1.1), bu yüzden 1.5'ten sonra silme tekrar denenebilir.

## Elenen alternatifler

- **BullMQ'nun kendi tekrar mekanizması (`attempts > 1`, backoff):** Yarım kalmış bir build'i baştan çalıştırmak, DB'deki durumu (`building`'deki bir satırı) ve logu tutarsız bırakırdı. Ayrıca deterministik hataları boşuna tekrar ederdi.
- **Outbox tablosu (iş kuyruğa DB transaction'ı içinden yazılır, ayrı bir süreç Redis'e taşır):** API-çökmesi penceresini tamamen kapatır, ama ek bir tablo ve ek bir döngü demek. `queued` build'in kendisi zaten bir outbox kaydı gibi davranıyor; reconciler onu 30 saniye içinde kuyruğa geri ekliyor.
- **BullMQ'nun stalled-job tespitine güvenip reaper yazmamak:** BullMQ yalnızca Redis'teki işi biliyor. DB'deki `building` satırını o düzeltmez. Worker öldüğünde iş yeniden verilse bile claim 0 satır döner ve build sonsuza kadar `building`'de kalırdı.
- **İptal için Redis Pub/Sub:** Mesaj, worker o an dinlemiyorsa kaybolur. TTL'li bir anahtar, yeniden başlayan bir worker tarafından da görülebiliyor ve saniyede bir `EXISTS` ucuz.

## Sonuçlar

- Redis tamamen kaybolsa bile `queued` build'ler kuyruğa geri ekleniyor, yarım kalanlar `failed` oluyor. Postgres'ten toparlanılıyor (Bölüm 5).
- Bir build en geç yaklaşık 60 + 60 saniyede `worker lost` oluyor (heartbeat eşiği + reaper aralığı). Yerine geçecek worker yeni işleri hemen alabiliyor.
- Testler (`jobs.test.ts`, `run-build.test.ts`): kuyruktan uçtan uca başarı, kuyrukta iptal edilen build'in atlanması, çalışan build'in bayrakla en geç bir saniyede durması, zaman aşımı, kapanışta bekleme ve süre dolunca `failed`, reaper, kuyruğa hiç girmemiş build'in reconciler'la işlenmesi, başarısız işin yeniden denenmesi. Ayrıca gerçek stack'te reconciler'ın bulduğu bir build GitHub'dan çekildi.
- **Kırılgan noktalar:**
  - Heartbeat aralığı (10 s) ile reaper eşiği (60 s) arasındaki pay, worker'ın uzun bir GC duraklaması ya da DB yavaşlığı yaşayacağı kadar geniş olmalı. Reaper canlı bir build'i bitirirse worker bunu bir sonraki heartbeat'te fark edip duruyor.
  - Kapanıştaki 30 saniye, Docker'ın varsayılan `stop_grace_period`'u olan 10 saniyeden uzun. Compose'da worker için 40 saniyeye çıkarıldı. Faz 2'de Kubernetes'te `terminationGracePeriodSeconds` da en az bu kadar olmalı; yoksa süreç kaydedemeden öldürülür ve build'i reaper bitirir.
