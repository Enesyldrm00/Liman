# 0006 — Build'de Docker socket kullanmanın riski ve neden geçici olduğu

- Durum: Kabul edildi
- Tarih: 2026-11-29
- Faz: 1

## Bağlam

Faz 1'de worker imajları host'un Docker daemon'ıyla build ediyor ve push ediyor; 1.5'te uygulama konteynerlerini de aynı yoldan başlatacak. Bunun için `/var/run/docker.sock` worker konteynerine bağlanıyor.

Socket'e erişebilen bir süreç Docker API'sinin tamamını kullanabilir. Örneğin host'un kök dizinini bağlayan privileged bir konteyner başlatabilir. Yani socket erişimi **host'ta root eşdeğeri** bir yetkidir. `:ro` bağlamak bunu değiştirmez: o, dosyanın kendisini korur, API çağrılarını değil (ADR-0001).

Üstüne, build edilen kod kullanıcının reposundan geliyor. Kötü niyetli bir `Dockerfile` build sırasında istediği komutu çalıştırabilir (Bölüm 13).

## Karar

- **Faz 1'de socket kullanılıyor ve bu risk bilerek kabul ediliyor.** Gerekçeler:
  - Sistemin tek kullanıcısı var. Public kayıt kapalı ve izin listesi GitHub ID'siyle tutuluyor (Bölüm 13, ADR-0003).
  - Yalnızca izinli kullanıcının kendi kurulumundaki repolar build ediliyor.
  - Hedef, Kubernetes'e geçmeden önce çalışan bir ürüne ulaşmak.
- **Riski daraltan önlemler:**
  - **Worker root değil.** `node` kullanıcısı socket'in grubuna `group_add` ile ekleniyor (Docker Desktop'ta gid 0; Linux host'ta socket'in grubu). Bu socket'in kendisinin root eşdeğeri olmasını değiştirmiyor, ama worker sürecindeki bir açık konteyner içinde doğrudan root olmuyor.
  - **Alt süreçler açık bir env ile çalışıyor.** `git` ve `docker`, worker'ın `process.env`'ini görmüyor; `DATABASE_URL` ve App ayarları onlara geçmiyor.
  - **Build bağlamı yalnızca clone edilen dizin.** `--file` verilmiyor ve kökteki `Dockerfile`'ın symlink değil düz dosya olması şart. Aksi halde bir repo, worker'daki bir dosyayı (ör. App'in özel anahtarı) Dockerfile olarak okutup hata mesajında yazdırabilirdi.
  - **Build anında sır yok.** Build arg ile secret geçirilmiyor (Bölüm 2). Clone token'ı repo'ya ve `contents: read`'e kısıtlı; clone bitince iptal ediliyor ve build'e hiç verilmiyor. `.git` dizini build bağlamından siliniyor.
  - **Disk koruması.** `--no-cache` kullanılıyor ve push'tan sonra lokal imaj siliniyor. Saatte bir eski build önbelleği ile kullanılmayan Liman imajları (`label=liman.app-id`) temizleniyor (Bölüm 13, "Diskin dolması").
- **Bu geçici bir çözüm.** Faz 2'de build, user namespace'li bir Buildah Job'a taşınıyor (ADR-0012). Worker'ın socket erişimi kalkıyor ve izolasyon kaynak, süre, disk limitleri ve NetworkPolicy ile sağlanıyor. `Builder` arayüzü bu geçiş için var: pipeline `DockerBuilder`'ı tanımıyor.

## Elenen alternatifler

- **Docker-in-Docker (privileged `dind` konteyneri):** Host socket'i yerine ayrı bir daemon kullanır, ama `--privileged` ister. Bu da host'ta neredeyse aynı yetki demek; üstüne ayrı bir imaj deposu, önbellek ve ağ getirir. Kazanç küçük, karmaşıklık büyük.
- **Rootless Docker ya da ayrı bir BuildKit daemon'ı:** Riski gerçekten azaltır, ama Faz 1'in hedefi bu değil. Faz 2'deki Buildah/user namespace çözümü aynı problemi Kubernetes içinde çözüyor; iki kez kurmaya değmez.
- **Socket proxy (ör. yalnızca belirli API uçlarına izin veren bir aracı):** `build` ve `push` serbest kaldığı sürece kötü niyetli bir Dockerfile yine build sırasında kod çalıştırır. 1.5'te `container create`'e de izin vermek gerekecek. Faydası sınırlı ve bakım yükü getiriyor.
- **Kaniko:** Faz 2 kararı (ADR-0012). Faz 1'de Docker zaten var.

## Sonuçlar

- **Kabul edilen risk:** İzinli kullanıcının repolarından biri ele geçirilirse (ör. kötü niyetli bir bağımlılık güncellemesiyle), build sırasında çalışan kod host'un Docker daemon'ına erişebilir. Bu, Faz 2'ye kadar tek kullanıcılı yerel ortam ya da kişisel bir VPS için kabul edilebilir; çok kullanıcılı bir ortam için değil.
- Socket'in grubu platforma göre değişiyor; compose dosyasında `group_add: ["0"]` Docker Desktop içindir. Linux host'ta değiştirilmesi gerekiyor (yorumda yazıyor).
- Testler: build bağlamı ve symlink kontrolü, açık env (worker'ın kendi değişkenleri alt sürece geçmiyor), token'ın argümanlarda ve çıktıda bulunmaması (`docker.test.ts`, `clone.test.ts`, `process.test.ts`).
