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

- **Build içindeki kodun gerçekte nereye erişebildiği (1.3 güvenlik denetimi).** `RUN` adımları worker'ın socket'ini görmüyor; daemon'ın kendi build konteynerlerinde, varsayılan bridge ağında çalışıyorlar. Asıl yanal hareket yolu **ağ**: Docker Desktop'ta `host.docker.internal`, host'un loopback'ine yayınlanmış her porta ulaşıyor. Linux host'ta 127.0.0.1'e bağlı portlar bridge'den görünmez, ama 0.0.0.0'a bağlı olanlar görünür.
  - 1.3'e kadar bu yoldan Postgres (`:5433`, sabit `liman/liman` parolası) ve parolasız Redis (`:6379`) açıktı. Kötü niyetli bir `RUN`, `sessions` tablosuna kendi token'ının özetini yazıp panele sahip olarak girebilir, env değerlerinin şifreli halini okuyabilir ya da Redis'e sahte iş ve iptal bayrağı koyabilirdi.
  - **Kapatıldı:** Postgres ve Redis parolaları artık `.env`'den geliyor (`POSTGRES_PASSWORD`, `REDIS_PASSWORD`). İkisi de varsayılan olarak host'a yayınlanmıyor; yalnızca `pnpm stack:up:host-ports` ile açılıyor (`compose.host-ports.yaml`). Bridge'den yapılan denemede 5433 ve 6379 kapalı göründü.
  - **Açık kalanlar:**
    - Registry (`127.0.0.1:5000`) açık, çünkü push'u host daemon'ı yapıyor. Kimlik doğrulaması yok: bir build başka bir uygulamanın imajını çekebilir ya da `liman/app-<id>` adıyla etiket itebilir. Deploy'lar etiketle değil, DB'deki digest'le yapıldığı için itilen etiket yayına çıkmıyor. İmajlarda sır yok, çünkü env yalnızca çalışma zamanında veriliyor.
    - Traefik `:80` ve paneli açık (park alanındaki madde).
    - Bir VPS'te bulut metadata servisi (169.254.169.254) açık.
  - **Kalıcı çözüm Faz 2.** BuildKit `--network` için yalnızca `default|none|host` kabul ediyor, bu yüzden Faz 1'de build'i ayrı bir ağa almak mümkün değil. Faz 2'de build Job'ları NetworkPolicy ile kısıtlanıyor.
- **1.5'ten itibaren aynı yollar çalışma zamanında da açık (1.5 güvenlik denetimi).** Artık her uygulama `liman-apps`'te sürekli çalışan bir konteyner. Build sırasındaki kod gibi o da Docker Desktop'ta `host.docker.internal:5000` üzerinden kimliksiz registry'ye ulaşıyor: başka uygulamaların imajlarını (yani kodlarını) çekebilir. Etiket itmek yayına çıkmıyor, çünkü deploy digest'le yapılıyor. Bir VPS'te metadata servisi de açık. Kapanışı aynı: Faz 2'de NetworkPolicy. VPS'e çıkmadan önce `liman-apps`'ten 169.254.169.254'ü host'ta bir `DOCKER-USER` iptables kuralıyla kesmek park alanına önerildi.
- **Uygulama konteynerlerinin yetkileri (1.5 güvenlik denetimi).** Uygulamalar privileged değil ve `no-new-privileges` ile çalışıyor. Docker'ın varsayılan Linux yetkileri düşürüldü; yalnızca `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID` ve `NET_BIND_SERVICE` kaldı. Asıl kapatılan `NET_RAW`: onunla bir uygulama `liman-apps`'te ARP sahteciliği yapıp Traefik'ten başka bir uygulamaya giden düz HTTP trafiğini kendine çekebilirdi. Kalan liste, root olarak başlayıp kendi kullanıcısına geçen ya da dosya sahipliğini düzelten imajlar için. Kubernetes'in "restricted" profiline yakın (Faz 2).
- **Uygulama diski.** Log rotasyonu var (10 MB × 3), ama konteynerin yazılabilir katmanına ya da imajın `VOLUME`'larına yazan bir uygulama host diskini doldurabilir. Docker Desktop'ta `StorageOpt` çalışmıyor; kabul edilen risk, Faz 2'de ephemeral-storage limitiyle kapanıyor.
- **Worker'a `.env`'in tamamı geçmiyor.** Compose'da yalnızca kullandığı değişkenler açıkça veriliyor; webhook sırrı ve OAuth client sırrı API'de kalıyor. Şifreleme anahtarı 1.5'te, env çözülmeye başlayınca ekleniyor.
- **`# syntax=` direktifi.** Dockerfile'ın ilk satırı BuildKit'e rastgele bir frontend imajı çektirip çalıştırabilir. Session'da secret/ssh yok ve `--allow` entitlement'ı verilmiyor (`network.host`, `security.insecure` kapalı), bu yüzden bugün bir `RUN`'dan fazla yetki kazandırmıyor; tedarik zinciri yüzeyini büyüten, kabul edilen bir risk.
- **Disk.** Build başına disk sınırı yok: tek commit'lik devasa bir ağaç ya da büyük bir `RUN` katmanı zaman aşımına (600 s) kadar diski doldurabilir. Saatlik prune yalnızca bir saatten eski önbelleği siliyor. Build başına ephemeral-storage limiti Faz 2'de geliyor. Prune ayrı bir zincirde çalışıyor; uzun sürse bile reaper, reconciler ve kapanış onu beklemiyor.
- **Kabul edilen risk:** İzinli kullanıcının repolarından biri ele geçirilirse (ör. kötü niyetli bir bağımlılık güncellemesiyle), build sırasında çalışan kod yukarıdaki açık kalan yollara erişebilir. Worker sürecinin kendisi ele geçirilirse socket üzerinden host'ta root olunur. Bu, Faz 2'ye kadar tek kullanıcılı yerel ortam ya da kişisel bir VPS için kabul edilebilir; çok kullanıcılı bir ortam için değil.
- Socket'in grubu platforma göre değişiyor; compose dosyasında `group_add: ["0"]` Docker Desktop içindir. Linux host'ta değiştirilmesi gerekiyor (yorumda yazıyor).
- Testler: build bağlamı ve symlink kontrolü, açık env (worker'ın kendi değişkenleri alt sürece geçmiyor), token'ın argümanlarda ve çıktıda bulunmaması, satır kesme noktasındaki token'ın da maskelenmesi, git'in yönlendirmeyi izlememesi (`docker.test.ts`, `clone.test.ts`, `process.test.ts`, `lines.test.ts`).
