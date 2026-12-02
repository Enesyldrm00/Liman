# 0009 — Env yalnızca çalışma zamanında; rollback env'i geri almaz

- Durum: Kabul edildi
- Tarih: 2026-12-02
- Faz: 1

## Bağlam

Bir uygulamanın env değişkenleri şifreli olarak `env_vars` tablosunda duruyor (Bölüm 7). Üç sorunun cevabı gerekiyor:

1. Env build sırasında da verilecek mi, yoksa yalnızca konteyner başlarken mi?
2. Env değişince çalışan sürüm ne olacak?
3. Bir rollback eski kodu geri getirirken eski env'i de getirmeli mi?

Uygulama Sözleşmesi (Bölüm 3) "Sırlar build sırasında gerekmez" diyor.

## Karar

- **Env yalnızca çalışma zamanında.** Worker deploy anında değerleri çözüp Engine API ile konteynere veriyor ve `PORT`'u ekliyor (ADR-0008). Build'e build-arg ya da secret olarak hiçbir değer gitmiyor. Değerler builder'a yalnızca loglarda maskelenmek için veriliyor (ADR-0007).
- **Rollback ve redeploy env'in bugünkü hâlini kullanıyor.** Rollback eski build'in **imajını** (digest'iyle) deploy ediyor, env'i geri almıyor. Env geçmişi tutulmuyor.
- **Env değişince çalışan sürüm kendiliğinden yenilenmiyor.** `apps.env_changed_at` alanı bir değer eklenince, değişince ya da bir anahtar silinince güncelleniyor (migration 0001). Hiç değer göndermeyen (yalnızca anahtarları koruyan) bir PUT bu alanı ilerletmiyor. Değer gönderen her PUT ise, değer aynı olsa bile ilerletiyor, çünkü API şifreli değerleri karşılaştırmıyor; bunun tek sonucu fazladan bir uyarı. Panel bu zamanı aktif deployment'ın `createdAt`'iyle karşılaştırıyor; env daha yeniyse "Yeniden deploy et" uyarısı ve düğmesi gösteriyor. Düğme `POST /api/apps/:id/deployments` ile bir `redeploy` başlatıyor. Bu, aynı imajın güncel env ile yeniden çalışması demek; build yapılmıyor ve akış normal deploy ile aynı.
- **Env'in toplam boyutu en fazla 1 MB.** Tek bir değer en fazla 32 KB ve en fazla 100 değişken olabiliyor, ama toplam ayrıca sınırlı. Linux'ta `execve`'nin argüman ve env sınırını aşan bir konteyner hiç başlamaz ve hata, anlaşılması zor bir "argument list too long" olur. 1 MB, `PORT`'a ve imajın kendi env'ine yer bırakıyor.
- **Aynı anda tek rollback/redeploy.** Bekleyen bir rollback ya da redeploy varken ikinci istek 409 alıyor. Panel de bu sırada düğmeleri kapatıyor.

## Elenen alternatifler

- **Env'i build'e de vermek (build-arg / BuildKit secret):**
  - Build-arg imaj geçmişine yazılır (`docker history`) ve registry'deki imajla birlikte taşınır.
  - Secret mount daha güvenli olurdu, ama o zaman sırrı değişen her uygulama için yeniden build gerekirdi.
  - Rollback'te "hangi env ile build edilmişti" sorusu ortaya çıkardı.
  - Sözleşme bunu zaten dışarıda bırakıyor.
- **Env değişince otomatik redeploy:** Birkaç değişkeni art arda kaydeden kullanıcı için art arda deploy demek. Yarım kalmış bir env (yeni anahtar eklendi, ilgili değer henüz girilmedi) ile otomatik yayın riskli. Kullanıcı ne zaman yayına alacağına kendisi karar veriyor.
- **Her deployment'a env'in anlık görüntüsünü bağlamak (rollback env'i de geri alır):**
  - Şifreli değerlerin kopyalarını çoğaltır. Silinen ya da döndürülen bir sır eski kayıtlarda yaşamaya devam ederdi.
  - Asıl tehlikesi şu: sızdığı için değiştirilen bir anahtar, rollback ile sessizce geri gelirdi.
  - Rollback'in amacı bozuk **kodu** geri almak. Env'i geri almak gerekirse kullanıcı onu açıkça değiştirir.

## Sonuçlar

- Rollback "kodu geri al" anlamına geliyor. Panelde onay metni bunu söylüyor: "Traffic moves once it passes its health check, with the current env."
- Eski bir sürüm yeni env ile uyumsuzsa (ör. eski kod kaldırılmış bir değişkeni bekliyor) rollback'in sağlık kontrolü başarısız olur ve mevcut sürüm çalışmaya devam eder. Güvenli taraf bu.
- Testler:
  - API: `env_changed_at`'in değer ya da anahtar değişince ilerlemesi, yalnızca anahtar korununca ilerlememesi, 1 MB sınırı, rollback/redeploy kuralları (409'lar, başka uygulamanın build'i 404).
  - Worker: rollback ve redeploy'un güncel env ile çalışması.
  - Panel: uyarının yalnızca env aktif deployment'tan yeniyse görünmesi ve env kaydedilince hemen çıkması.
- Env değerleri konteynerin `Config.Env` alanına giriyor. Docker bunları host diskinde (`/var/lib/docker/containers/<id>/config.v2.json`) düz metin olarak saklıyor ve `docker inspect` ile görünüyorlar. Bu, Engine API ile env vermenin doğal sonucu: komut satırına göre zaten daha iyi, ve socket'e yalnızca worker ile Traefik erişiyor (ADR-0006). Faz 2'de Kubernetes Secret'ları aynı yeri alacak.
- Saklanan bir değer başka bir şifreleme anahtarıyla yazılmışsa (anahtar değişmişse), o anahtarı koruyan bir PUT 409 alıyor ve hangi değerlerin yeniden girilmesi gerektiğini söylüyor (inceleme bulgusu: önceden 500'dü).
- Kırılgan nokta: Panel aktif deployment'ı geçmişin yüklü sayfalarında arıyor. Aktif deployment'tan sonra 20'den fazla başarısız deployment birikirse uyarı, eski sayfalar yüklenene kadar görünmez.
