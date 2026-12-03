# Liman — Notlar

Faz özetleri ve mülakat hazırlığı. Alt bölüm notları önce "Taslak notlar" altında birikir, faz sonunda (`/faz-kapat`) faz bölümüne işlenir.

## Taslak notlar

### 1.1 Uygulama yönetimi

- Uçlar: `GET/POST /api/apps`, `GET/PATCH/DELETE /api/apps/:id`, `GET/PUT /api/apps/:id/env`. Oluştururken kurulumun sahibi, repo (`findInstalledRepo`; ID ile doğrudan sorgu her public repoyu bulur) ve dal (`getBranch`) GitHub'dan kontrol ediliyor; eşleşme için yalnızca `repo_id` kullanılıyor. Subdomain yarışını DB'deki unique kısıt çözüyor (5 eşzamanlı istekten tam biri 201). PATCH yalnızca dal, port ve sağlık yolunu değiştiriyor; ad ve subdomain sabit. Liste subdomain'e göre sıralı, imleç son subdomain (base64url).
- Env: AES-256-GCM, değer başına rastgele 12 baytlık nonce, `v1:` öneki, AAD = `app_id:key`. Kod `@liman/db`'de, çünkü API yazıyor, worker 1.5'te okuyacak ve panel bu paketi göremiyor. Anahtar açılışta `KeyObject` olarak ayrıştırılıyor; yoksa API başlamıyor. Değerler API'den hiç geri dönmüyor. PUT bütün listeyi alıyor: listede olmayan silinir, değeri boş gelen eski değerini korur (şifreli metni ve `updated_at`'i değişmez), yeni anahtar boş gelirse 400. PUT uygulama satırını `FOR NO KEY UPDATE` ile kilitliyor (1.2'deki build eklemelerinin FK kilidini bekletmez); eşzamanlı yazmalar sırayla işleniyor ve sonuç karışık bir liste olmuyor.
- Silme: koşullu güncelleme `active → deleting`, commit'ten sonra `liman-pipeline` kuyruğuna `cleanup-app` (iş kimliği = app id), 202. Tekrar çağırmak güvenli: `deleting` bir uygulama için iş yeniden eklenir (aynı kimlik, çift iş yok), başarısız iş yeniden denenir. API commit ile kuyruk arasında çökerse silmeyi tekrar etmek yetiyor. İşi işleyecek worker 1.5'te geliyor; o zamana kadar uygulama `deleting`'de bekler ve subdomain dolu kalır. Panelde `deleting` bir uygulama için "Retry cleanup" düğmesi var (aynı DELETE).
- 0.8'den kalan yarış gerçekti ve düzeltildi. Senkron, silinecek kurulumları tek bir `DELETE … WHERE NOT EXISTS (apps)` ile siliyordu. READ COMMITTED'da bu sorgu, aynı anda eklenen uygulamanın commit'ini bekledikten sonra NOT EXISTS'i eski anlık görüntüyle değerlendiriyor, uygulamayı görmüyor ve RESTRICT girişi 23001 ile düşürüyordu. Artık önce satırlar `FOR UPDATE` ile kilitleniyor, DELETE yeni bir sorgu olarak taze anlık görüntüyle çalışıyor; uygulama oluşturma da kurulum satırını `FOR KEY SHARE` ile tutuyor. Düzeltme geri alınınca test 23001 ile kırılıyor.
- Panel: ana sayfa uygulama listesi oldu. `/apps/new` sihirbazı kurulum → repo → dal → ayrıntılar sırasıyla ilerliyor; ad ve subdomain repo adından öneriliyor, alanlar shared şemalarıyla önceden doğrulanıyor, API'nin alan hataları alanın yanında gösteriliyor. `/apps/:id` ayrıntıları, env düzenleyiciyi (değerler yalnızca yazılır, kayıttan sonra kutular boşalır) ve onaylı silmeyi içeriyor. Park alanından onaylı clickjacking koruması: Traefik middleware'i panel ve API cevaplarına `X-Frame-Options: DENY` ve `frame-ancestors 'none'` ekliyor (curl ile doğrulandı).
- **Kırılgan noktalar:**
  - Clickjacking başlıkları yalnızca Traefik'te; API'ye Traefik'siz gelen istek başlıksız döner. Faz 2'de K8s'te Traefik Middleware kaynağı olarak yeniden yazılmalı. Otomatik testi yok, yalnızca curl ile denendi.
  - `express.json` sınırı rotaya göre değişiyor: env için 6.5 MB, diğerleri için 16 KB. Env router'ı apps router'ından **önce** bağlanmalı, yoksa 16 KB'lık parser env isteğini 413 ile reddeder (bir test bunu yakalıyor).
  - Tamamlanmış bir `cleanup-app` işi Redis'te durduğu sürece (son 1000 iş) aynı kimlikle yeni iş eklenemez. Uygulama satırı iş bitince silindiği için bugün sorun değil; ama worker satırı silmeden işi başarılı bitirirse silme bir daha tetiklenemez (1.5'te dikkat).
  - Kurulum kaldırılınca uygulamalara ne olacağı (RESTRICT) 1.2'deki webhook senkronunda karara bağlanacak.
  - Env değişince çalışan uygulama yenilenmiyor; "Yeniden deploy et" uyarısı 1.5'te geliyor.
  - 1.5 için: worker sağlık adresini `new URL(healthPath, base)` ile değil, sabit `http://<konteyner>:<port>` + yol birleştirerek kurmalı ve sonra host'u kontrol etmeli. Şema `//` ile başlayan ve `.`/`..` içeren yolları zaten reddediyor (güvenlik denetimi: `//redis:6379` iç ağa istek attırırdı). Worker git ve docker'ı `process.env`'i aktarmadan, açık bir `env` ile çalıştırmalı.
  - Env'in toplam boyutu sınırsız: 100 × 32 KB = 3,2 MB, Linux'un `execve` sınırının (~2 MB) üstünde; kullanıcı kendi konteynerinin açılmasını engelleyebilir. Toplam sınır kararı Enes'te.
  - Aynı başarısız işi eşzamanlı iki DELETE'in `retry` etmesine karşı `queue.ts`'de bir `try/catch` var, ama yarışı güvenilir şekilde üreten bir test yazılamadı (yazılan test düzeltmesiz de geçiyordu, kaldırıldı).
- İnceleme ve güvenlik denetimi düzeltmeleri: panelin kendi host'u (`LIMAN_PUBLIC_URL`) subdomain olarak alınamıyor; GitHub'ın yeniden adlandırılmış dala yaptığı yönlendirme reddediliyor; env anahtarı en fazla 128 karakter; `url` alanı yalnızca http(s); sihirbaz forma eşlenemeyen alan hatalarını da gösteriyor; env kutuları parola yöneticilerine kapalı ve düz değerler mutation önbelleğinde kalmıyor; PATCH'in koşullu UPDATE'i ve kilit yarışları artık deterministik testlerle (`pg_stat_activity`) doğrulanıyor.

### 1.2 Webhook

- İnceleme ve güvenlik denetimi sonrası: uç, gövdeyi okumadan önce `Content-Encoding` (415), imza biçimi (401) ve teslimat başlıklarını (400) kontrol ediyor; `inflate` kapalı. Böylece imzasız biri sıkıştırılmış küçük gövdelerle her istekte 25 MB açtıramıyor. Kurulum şeması olaya özgü alanları istiyor ve başka App'in olayları yok sayılıyor (olay adı imzalı değil). Bütün uygulamalar commit'i zaten build ettiyse cevap `already_built`. Redis `MULTI` cevabındaki komut hataları loglanıyor. smee kendi `liman-webhooks` ağında, yalnızca API'ye ulaşıyor. Eşzamanlı push'lar için iki yeni test kilidi kaldırınca kırılıyor.

- `POST /api/webhooks/github` Origin kontrolünden ve oturumdan önce bağlanıyor; tek kanıt HMAC imzası (ADR-0003). Gövde `express.raw` ile 25 MB'a kadar ham bayt olarak alınıyor. `X-Hub-Signature-256` önce biçim olarak (`sha256=` + 64 küçük hex) kontrol ediliyor, sonra ham gövdenin HMAC'iyle `timingSafeEqual` ile karşılaştırılıyor. İmza doğrulanmadan hiçbir şey ayrıştırılmıyor ya da yazılmıyor; geçersizse 401. Doğrulama GitHub'ın dokümandaki örnek imzasıyla da test ediliyor. `GITHUB_WEBHOOK_SECRET` zorunlu (en az 20 karakter).
- Push: tag, dal silme ve dal olmayan ref'ler 202 ile yok sayılıyor. Eşleşme `repo_id` + dal + kurulumun GitHub ID'si + `active` uygulama; her eşleşen uygulamaya bir build (senaryo 9). Eşleşme yoksa 202 ve hiçbir kayıt yok. Tek transaction: eşleşen uygulamalar `FOR NO KEY UPDATE OF apps` ile kilitleniyor, delivery `ON CONFLICT DO NOTHING` ile yazılıyor (satır dönmezse "duplicate", senaryo 7), uygulamanın `queued` build'leri koşullu güncellemeyle `cancelled` oluyor (senaryo 1), yeni build ekleniyor. Commit'ten sonra çalışan build'lere (`cloning/building/pushing`) `liman:build:<id>:cancel` bayrağı (TTL 1 saat, senaryo 2) ve `build` işleri (iş kimliği = build id). `deploying` build'e dokunulmuyor (senaryo 3). Redis o anda düşerse build'ler kalıyor; 1.3'teki reconciler kuyruğa ekleyecek (senaryo 8).
- Park alanından onaylı tekrar koruması: aynı uygulama ve commit için push kaynaklı bir build varsa yenisi açılmıyor (`alreadyBuilt`). Delivery kimliği imzanın kapsamında değil, smee kanalını gören biri imzalı gövdeyi yeni bir kimlikle yeniden gönderebilirdi.
- Kurulum olayları (ADR-0021): yalnızca var olan satırlar güncelleniyor; `created` satır açmıyor (ADR-0002). `suspend`/`unsuspend` `suspended_at`'i değiştiriyor, `deleted` uygulaması olmayan satırı siliyor; uygulaması olan satır kalıyor ve askıda gibi işaretleniyor, uygulamalar çalışmaya devam ediyor.
- smee: compose'da `webhooks` profilli `smee` servisi (`pnpm stack:webhooks`), `smee-client` sabit sürümle. Konteynere `.env`'den yalnızca `SMEE_URL` geçiyor.
- Ölçüm: testte 50 push'ta p95 **19 ms** (hedef 200 ms; uç yalnızca DB ve Redis'e yazıyor, GitHub'a gitmiyor).
- Uçtan uca (smee üzerinden, GitHub'ın "redeliver" API'siyle): dal silme push'u imzayı geçip 202 `branch_deleted` aldı; Liman reposunun `main` dalı için geçici bir uygulamayla gerçek bir push teslimatı tek bir `queued` build ve `build` işi açtı; aynı teslimatın tekrarı `duplicate` döndü. Test uygulaması ve build'i sonra silindi.
- **Kırılgan noktalar:**
  - smee.io gövdeyi ayrıştırıp yeniden JSON'a çeviriyor; şimdiye kadar baytlar aynı çıktı ve imza tuttu, ama GitHub kaçışlı bir karakter gönderirse (ör. ` `) lokalde 401 görülebilir. Üretimde GitHub doğrudan API'ye gönderiyor.
  - GitHub'ın "Redeliver"ı aynı delivery kimliğini kullanıyor: tekrar gönderilen teslimat `duplicate` olur. Yeniden denemek için yeni commit gerekir.
  - Tekrar koruması yüzünden aynı commit'i bilerek yeniden push etmek build başlatmıyor. Daha yeni bir commit'ten sonra dalı eski (daha önce build edilmiş) bir commit'e geri almak da yeni build açmıyor; yayında yeni sürüm kalır. Geri almak için elle build (1.7) ya da rollback (1.5).
  - Yok sayılan teslimatlar kaydedilmiyor; aynı kimlikle sonradan eşleşecek bir teslimat gelirse (ör. arada uygulama oluşturulduysa) işlenir. İstenen davranış bu.
  - Kaldırılıp yeniden kurulan App yeni kurulum kimliği alıyor; eski kuruluma bağlı uygulamalar yeniden oluşturulmalı (ADR-0021).
  - `webhook_deliveries` 7 günlük temizliği Faz 3'te; o zamana kadar büyüyor (yalnızca işlenen teslimatlar).

### 1.3 Worker ve durum makinesi

- **Pipeline** (ADR-0004, ADR-0005): claim → clone → build → push → deploy. Her adım tek bir koşullu `UPDATE`; 0 satır dönerse build başkasınındır ve worker ona dokunmuyor. Claim `heartbeat_at`'i aynı ifadede yazıyor. `deploying → succeeded`, yeni deployment `active` ve eskisi `superseded` tek transaction'da.
  - Heartbeat 10 saniyede bir, iptal bayrağı saniyede bir ve adım aralarında kontrol ediliyor. Zaman aşımı clone, build ve push'u birlikte kapsıyor; push'tan sonra iptal ve zaman aşımı yok sayılıyor.
  - Reaper ve reconciler dakikada bir çalışıyor: heartbeat'i 60 saniyeden eski build `failed ("worker lost")` oluyor, 30 saniyeden eski `queued` build'in işi yeniden ekleniyor.
  - SIGTERM'de yeni iş alınmıyor; 30 saniye sonra çalışan build'ler `failed ("worker shutdown")` oluyor. Compose `stop_grace_period` 40 saniye.
  - İptal ya da zaman aşımında alt sürecin bütün süreç grubu öldürülüyor.
- **Clone ve build:**
  - Her build yalnızca o repo'ya ve `contents: read`'e kısıtlı yeni bir token alıyor; clone'dan sonra token iptal ediliyor. Token git'e `GIT_CONFIG_*` env'iyle `extraHeader` olarak veriliyor; URL'de ve argümanda yok. Yönlendirmeler kapalı.
  - Repo adı her build'de ID'den sorgulanıyor. Commit SHA ile tek commit çekiliyor (`--depth 1`) ve `.git` siliniyor.
  - Build kökteki düz (symlink olmayan) `Dockerfile` ile, `--no-cache` ve `liman.app-id` / `liman.build-id` label'larıyla yapılıyor. Digest push çıktısından alınıyor; push'tan sonra lokal imaj siliniyor. Saatte bir build önbelleği ve kullanılmayan Liman imajları temizleniyor.
  - GitHub App kodu `packages/github`'a taşındı; API ve worker ortak kullanıyor.
- **Gerçek stack'te denendi:** Liman reposunun `main` dalı için geçici bir uygulama açıldı ve build'i elle `queued` olarak eklendi. Reconciler işi kuyruğa koydu, worker gerçek token ile commit'i çekti ve kökte `Dockerfile` olmadığı için build `failed (cloning)` oldu. Token iptal edildi ve loglarda token yok. Build ve push, testte gerçek daemon ve bir registry konteyneriyle doğrulandı.
- **İnceleme ve denetimin yakaladıkları:**
  - Bir build'in `RUN` adımları `host.docker.internal` üzerinden host'a yayınlanmış Postgres (sabit parola) ve parolasız Redis'e ulaşabiliyordu. Artık ikisi de parolalı ve host'a yayınlanmıyor (`pnpm stack:up:host-ports` ile açılıyor). Yerel `.env`'e `POSTGRES_PASSWORD` / `REDIS_PASSWORD` eklendi.
  - Worker'a `.env`'in tamamı geçiyordu; artık yalnızca kullandığı değişkenler geçiyor.
  - Kapanış uzun bir prune'u bekleyip yeni iş almaya devam ediyordu; prune artık ayrı zincirde ve iptal edilebiliyor.
  - Adım aralarındaki tek bir Redis hatası build'i düşürüyordu.
  - Maskeleme satır kesildikten sonra yapılıyordu; artık önce maskeleniyor.
  - Reconciler'da bir build'deki hata bütün turu kesiyordu.
  - Bu bölümün testlerini yazarken bulunan hata: build bittikten sonra yolda olan bir heartbeat cevabı deploy sinyalini iptal edebiliyordu.
- **Kırılgan noktalar:**
  - `DockerDeployer` 1.5'e kadar iskelet: gerçek stack'te build'ler `failed (deploying)` ile bitiyor ve imaj registry'de kalıyor. `cleanup-app` işleri de o zamana kadar düşüyor.
  - 1.5'te yapılacaklar (ADR-0004):
    - `startDeploy`'a "uygulama `active`" koşulu; silinen uygulamanın build'i deploy'a ilerleyebiliyor.
    - Advisory lock; iki eşzamanlı `finishDeploy` çakışabiliyor.
    - Sinyal gelince deployer eski sürümü ayakta tutmalı.
  - Build kodu Faz 2'ye kadar registry'ye (5000, push için açık olmak zorunda), Traefik `:80`'e ve bir VPS'te metadata servisine erişebiliyor. Build başına disk sınırı yok. `# syntax=` frontend'i kabul edilen risk (ADR-0006).
  - `group_add: ["0"]` Docker Desktop içindir; Linux host'ta socket'in grubu verilmeli.
  - Build logu DB'ye yazılmıyor, yalnızca hata mesajında maskelenmiş son satırlar var. Log 1.4'te.
  - Windows'ta süreç grubu yok, ağaç `taskkill /T` ile öldürülüyor. Süreç grubu ve symlink testleri yalnızca Linux'ta (CI) koşuyor.
  - Postgres parolası yalnızca volume ilk oluşturulurken uygulanıyor; değiştirmek için `ALTER USER` gerekiyor (README).

### 1.4 Canlı log

- **Worker:**
  - Her satıra build içinde artan bir `seq` veriliyor. Satırlar 250 ms'de bir ya da 100 satırda bir `build_logs`'a toplu yazılıyor, **ancak yazıldıktan sonra** `liman:build:<id>:logs` kanalına yayınlanıyor. Yazma başarısız olursa yayın da yapılmıyor (ADR-0007).
  - Build başına 20.000 satır sınırı var. NUL karakteri temizleniyor, çünkü Postgres `text` alanı onu kabul etmiyor ve bütün batch düşüyordu.
  - Build son durumuna geçince ve son satırlar yazılınca `end` yayınlanıyor. Log yazıcısı `runBuild`'de claim'den hemen sonra açılıyor ve `finally` içinde kapanıyor, böylece her yolda `end` gidiyor.
- **Maskeleme:**
  - Worker artık `LIMAN_ENCRYPTION_KEY`'i alıyor ve uygulamanın env değerlerini çözüp maskeliyor. Değerler builder'a ve git'e de veriliyor, yani uzun satır kesilmeden önce maskeleniyor.
  - Çok satırlı bir değerin (PEM anahtarı gibi) her satırı ayrıca maskeleniyor.
  - Webhook sırrı worker'a bilerek verilmiyor; bu Bölüm 11'den bir sapma (ADR-0007, ROADMAP'e not düşüldü).
- **API:**
  - Süreç başına tek Redis abone bağlantısı var ("hub"); bir build'in istemcileri tek kanal aboneliğini paylaşıyor.
  - SSE ucunun sırası: abone ol → tablodan `Last-Event-ID`/`after_seq` sonrasını oku → bekleyen mesajları `seq` ile ayıklayarak gönder → canlı akış.
  - 15 saniyelik heartbeat aynı zamanda bir yetişme turu: kayıp yayınları tablodan okuyor, `end` gelmeden biten build'i (API'nin iptal ettiği ya da reaper'ın düşürdüğü) bitişinden 5 sn sonra kapatıyor, oturum silindiyse akışı kesiyor.
  - Redis yoksa tablo 2 sn'de bir okunuyor.
  - Diğer uçlar: build listesi, detay, sayfalı log ve iptal. İptal kuyruktaki build için 200, çalışan build için bayrakla 202, `deploying` ve bitmiş build için 409 dönüyor.
- **Panel:**
  - Uygulama sayfasında build listesi var; `/builds/:id` sayfasında EventSource ile canlı log akıyor.
  - Satırlar 50 ms'lik paketlerle ekleniyor. stderr kırmızı, `system` satırları farklı stilde.
  - Otomatik kaydırma kullanıcı yukarı kaydırınca duruyor. Bağlantı göstergesi ve iptal düğmesi var.
- **Gerçek stack'te denendi:** Traefik arkasında `curl` ile bağlanıldı. Heartbeat geldi, reconciler build'i aldı, worker'ın satırı canlı aktı ve `end` ile akış kapandı. Deneme için açılan oturum ve build sonra silindi.
- **İnceleme ve denetimin yakaladıkları:**
  - `build_logs`'a yazma başarısız olunca Drizzle'ın hata mesajı satırların kendisini worker loguna döküyordu. `safeError` `@liman/db`'ye taşındı; worker artık yalnızca hata kodunu logluyor (`errorFields`).
  - Çok satırlı env değerleri hiç maskelenmiyordu. Satır sonu olmayan bir çıktı zorla bölünürken 1024 karakterden uzun bir sır bölme noktasında yarım kalıyordu.
  - API kapanırken yoklama modundaki akışlar kapanmıyor, `server.close()` asılı kalıyordu.
  - Env okumasındaki bir DB hatası build'i 60 sn `cloning`'de bırakıyordu.
  - Okumayan bir istemcide canlı mesajlar sınırsız birikiyordu. Artık istemci başına en fazla 10 mesaj tutuluyor, fazlası tablodan okunuyor; 30 sn okumayan istemcinin bağlantısı kesiliyor.
  - Hub'da UNSUBSCRIBE geç gidip yeni istemcinin aboneliğini silebiliyordu.
  - int4 dışı `after_seq` 500 dönüyordu.
  - Senaryo 5 dalının testi yoktu.
  - Enes'in onayıyla eklendi: çıkışta akışın kesilmesi ve kullanıcı başına 20 akış sınırı (aşılınca 429).
- **Testler:** 4 istemci 400 satır yazılırken farklı anlarda bağlanıyor ve her biri 1–400'ü eksiksiz ve tekrarsız alıyor; `Last-Event-ID` ile devam ediliyor (Bölüm 14). `seq` ayıklaması kapatılınca iki SSE testi kırılıyor.
- **Kırılgan noktalar:**
  - Worker'ın DB'ye yazamadığı satırlar kalıcı olarak kayboluyor.
  - 5 sn'lik pay bir tahmin.
  - Çok satırlı değerin 8 karakterden kısa satırları ayrı maskelenmiyor.
  - Akış sınırı süreç başına; Faz 2'de birden çok API kopyası olursa toplam sınır kopya sayısıyla çarpılır.
  - Webhook'un iptal ettiği kuyruktaki build'in açık akışı ancak heartbeat ile (15–20 sn) kapanıyor. Park alanı önerisi: commit'ten sonra `end` yayınlamak.
  - `EventSource` 401/404/429'da yeniden denemiyor; panel yalnızca "Disconnected" gösteriyor.

### 1.5 Deploy (Docker)

- **Konteyner (ADR-0008):**
  - Ad `liman-app-<appId>-<deploymentId>`, ağ `liman-apps`.
  - Limitler: 256 MB (swap yok), 0.5 CPU, 256 pids.
  - Güvenlik: privileged yok, `no-new-privileges`. Bütün yetkiler düşürülüyor; yalnızca `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID` ve `NET_BIND_SERVICE` geri veriliyor.
  - Log rotasyonu 10 MB × 3.
  - Docker'a CLI değil Engine API ile gidiliyor. Env JSON gövdede taşınıyor; komut satırına ve CLI'nin ortamına girmiyor.
  - DNS etiketi 63 karakteri geçemediği için sağlık kontrolü ve Traefik kısa bir takma ad kullanıyor: `d-<deploymentId>`.
- **Sağlık kontrolünü worker yapıyor.** 2 sn'de bir istek, art arda 3 yanıt 200–399 aralığında olmalı, yönlendirme izlenmiyor. Konteyner önce `restart: no` ile açılıyor, sağlıklı olunca `unless-stopped` yapılıyor. Böylece erken çıkışta çıkış kodu doğru kalıyor ve son 50 satır build loguna yazılıyor (gerçek daemon testinde bulundu).
- **Trafik geçişi:**
  1. Traefik dosyası geçici dosyaya yazılıp `rename` ile yerine konuyor.
  2. Worker, Traefik API'sinden yeni upstream'in yüklendiğini kontrol ediyor.
  3. DB transaction'ı (`active`/`superseded`/`succeeded`) yapılıyor.
  4. **Ancak bundan sonra** eski konteyner duruyor (SIGTERM, 25 sn).

  DB kaydı alınamazsa eski rota geri yazılıyor, Traefik'in onu yüklemesi bekleniyor ve ancak sonra yeni konteyner siliniyor.
- **Kilit ve eskime:** Uygulama başına advisory lock var. `startDeploy` uygulamanın `active` olmasını şart koşuyor. Eskime kontrolü (senaryo 4) rollback ve redeploy'u da kapsıyor.
- **API:** `GET/POST /api/apps/:id/deployments` (rollback/redeploy).
  - Build yapılmıyor, imaj digest'iyle yeniden çalışıyor.
  - Uygulama başına aynı anda tek istek; ikincisi 409 alıyor.
  - Takılan istekler için: 30 sn'de iş yeniden ekleniyor, 5 dk'da (kilit boşsa) deployment `failed` oluyor.
- **Env (ADR-0009):** Env yalnızca çalışma zamanında veriliyor; rollback env'i geri almıyor.
  - `apps.env_changed_at` alanı eklendi (migration 0001).
  - Env toplamı en fazla 1 MB.
  - Saklanan bir değer başka anahtarla şifrelenmişse PUT 409 dönüyor.
- **`cleanup-app`:** Önce konteynerler ve rota, en son uygulama satırı siliniyor. Açılışta reconcile, DB'deki aktif deployment'lar ile çalışanları eşitliyor.
- **Traefik:**
  - `api.insecure` kaldırıldı. API yalnızca `liman-internal`'ın üst yarısından (`10.89.0.128/25`) erişilebilir; worker oraya `traefik-internal` takma adıyla gidiyor.
  - `:8080` host'ta yayınlanmıyor.
  - Rota dosyaları `traefik-dynamic` volume'unda.
  - Benzer adlı başlıklar atılıyor (`aliasHeadersStrategy: delete`).
- **Panel:**
  - Deploy geçmişi.
  - "Roll back to this version" düğmesi: onaylı, her build için bir kez, canlı build'de çıkmıyor.
  - Env değişince "Redeploy" uyarısı; env kaydedilince uyarı hemen çıkıyor.
  - Clickjacking başlıkları (`X-Frame-Options: DENY`, `frame-ancestors 'none'`) zaten vardı, doğrulandı.
- **Gerçek stack'te denendi (2026-12-02):** Smee üzerinden gerçek push'larla, `liman-sample-app` ile.
  - Push → yayında: ~10 sn.
  - `/healthz` 500 dönen commit → build `failed (deploying)`. Deploy boyunca 50 isteğin 50'si de eski sürümden 200 aldı.
  - Panelden rollback: 6 sn.
  - Env değişikliği → panelden Redeploy: 8 sn.
  - `cleanup-app`: takılı kalmış 3 uygulama silindi.
  - Env değeri loglarda geçmiyor. Uygulama konteynerinde root bile `NET_RAW`'ı alamıyor.
- **Gerçek stack'in, incelemenin ve denetimin yakaladıkları:**
  - **Kritik (güvenlik denetimi, canlı yeniden üretildi):** İmajdaki `traefik.*` label'larını Traefik'in Docker provider'ı rota olarak alıyordu. Bir imaj `:80`'de panelin host'unu ele geçirebilir ya da Traefik API'sini açabilirdi. Düzeltme iki katmanlı: worker `traefik.enable=false` koyuyor, provider'ın kısıtı ise `liman.app-id` taşıyan konteynerleri dışarıda bırakıyor. Katmanlar ayrı ayrı da denendi.
  - Worker iki ağda olduğu için `traefik` adı `liman-apps` adresine çözülüyordu. Traefik API'si 403 döndüğü için her deploy düşecekti; çözüm `traefik-internal` takma adı.
  - `NET_RAW` açıktı ve `liman-apps`'te ARP sahteciliği mümkündü; yetkiler düşürüldü. Allow list ağ geçidini de kapsıyordu.
  - Geri almada 502 penceresi vardı. Belirsiz bir commit'te yanlış geri alma yapılabiliyordu. Kilit bağlantısı koptuğunda deploy kilitsiz devam ediyordu.
  - `finishRequestedDeployment` koşullu UPDATE kalıbına çevrildi.
  - Env PUT, anahtar değişmişse 500 dönüyordu.
  - Konteyner baştan `unless-stopped` açılınca erken çıkış yakalanamıyordu.
  - Bir teşhis dersi: yurt ağında `apk` indeksinin bozuk gelmesi araya giren bir proxy'den değil, yavaş indirmenin yarıda kesilmesinden kaynaklanıyordu.
- **Testler:**
  - Gerçek daemon testi `docker.test.ts` (CI/Linux).
  - Rota yazma, bekleme ve geri yükleme.
  - Sağlık kontrolü.
  - Rollback ve redeploy.
  - Geri alma yolları: reaper yarışı, commit'ten önce ya da sonra kopan bağlantı, kopan kilit.
  - Build deploy'unu bekleyen rollback (senaryo 3 + 4).
  - Yetki ve label ayarları.
  - Panel geçmişi, rollback ve redeploy uyarısı.
  - Yeni testlerin bir kısmı kodu bilerek bozarak denendi.
- **Kırılgan noktalar:**
  - Registry (`host.docker.internal:5000`) ve VPS'te metadata servisi uygulamalara açık (ADR-0006); kapanışı Faz 2'de NetworkPolicy ile.
  - Uygulama diskine sınır yok.
  - Env değerleri host diskinde düz metin (`config.v2.json`).
  - Rota yüklemesi Traefik API'sine bağlı. API erişilemezse deploy düşüyor ve eski sürüm kalıyor.
  - Hiçbir Liman label'ı taşımayan ama kendini `liman` projesinden gösteren bir konteyner rota alabilir. Bunu yalnızca socket'e erişen biri başlatabilir.
  - Panel aktif deployment'ı yüklü sayfalarda arıyor. Aktif olandan sonra 20'den fazla başarısız deployment birikirse uyarı görünmeyebilir.
  - Env değeri aynı olsa bile PUT `env_changed_at`'i ilerletiyor; sonucu fazladan bir uyarı.
  - Türkçe klavyede Shift+i `İ` üretiyor ve anahtar (doğru olarak) reddediliyor, ama hata mesajı sorunlu karakteri göstermiyor.
  - Linux host'ta `group_add` socket'in grubuna göre ayarlanmalı.
- **Park alanı önerileri (Enes'in onayını bekliyor):**
  - `liman-apps`'ten 169.254.169.254'ü `DOCKER-USER` kuralıyla kesmek (VPS öncesi).
  - Env hata mesajında geçersiz karakteri göstermek.
  - `.env` yapıştırıp toplu içe aktarma.

### 1.6 Testler, ölçüm, demo

- **Bölüm 14 senaryo denetimi:** Zorunlu birim ve entegrasyon senaryolarının hepsinin testi 1.1–1.5'te yazılmıştı; eksik çıkmadı, yeni test eklenmedi. Nerede olduklarını aşağıdaki tablo gösteriyor.

  | Senaryo | Test |
  |---|---|
  | Subdomain geçerli/geçersiz/rezerve | `packages/shared/src/subdomain.test.ts` |
  | HMAC: doğru, yanlış, eksik başlık, farklı uzunluk | `apps/api/src/webhooks/signature.test.ts` |
  | Şifreleme: gidiş-dönüş, AAD, sürüm öneki | `packages/db/src/crypto.test.ts` |
  | Log: `\r`, uzun satır, maskeleme | `apps/worker/src/logs/lines.test.ts`, `writer.test.ts` |
  | Geçersiz imza → 401, kayıt yok; yanlış dal → 202; aynı delivery → tek build | `apps/api/src/webhooks/webhook.test.ts` |
  | Mutlu yol, tek aktif deployment | `apps/worker/src/pipeline/run-build.test.ts` ("happy path") |
  | Senaryo 1, 2, 3, 4 | `webhook.test.ts`, `run-build.test.ts`, `jobs.test.ts`, `transitions.test.ts` |
  | Zaman aşımı → `failed` | `run-build.test.ts` ("fails with 'timeout'") |
  | Sağlık kontrolü başarısız → eski deployment aktif | `run-build.test.ts`, `run-deployment.test.ts`, `deployers/docker.test.ts` |
  | Worker kaybı → reaper; kuyruğa eklenmemiş build → reconciler | `apps/worker/src/jobs/jobs.test.ts` |
  | SSE: boşluk/çift yok, `Last-Event-ID` | `apps/api/src/routes/builds.test.ts` |
  | Origin hatalı POST → 403 | `apps/api/src/routes/apps.test.ts`, `auth.test.ts` |

- **`liman-sample-app` senaryoları etiket:** `good`, `good-next`, `bad-health`, `bad-build` ve `crash` main'in dışında birer commit. Etiket seçildi, çünkü SHA'sı değişmiyor; e2e ve demo her seferinde aynı commit'i kullanıyor. Worker SHA'yı doğrudan çektiği için commit'in main'de olması gerekmiyor; bir etiketten erişilebilmesi yetiyor. `good-next`, güncellemeyi ölçmek için ikinci sağlam sürüm.
- **e2e betiği (`scripts/e2e`, `pnpm e2e`):**
  - Gerçek push yerine **imzalı sahte webhook** gönderiyor. Clone, build, registry, konteyner ve Traefik gerçek.
  - API'yi panelin kullandığı gibi kullanıyor: `liman_session` çerezi ve her yazmada panelin `Origin`'i. Yanıtlar `@liman/shared` şemalarıyla doğrulanıyor.
  - **Neden her çalışmada yeni uygulama?** Tekrar koruması (1.2) aynı uygulamada aynı commit'i push'tan bir kez build ediyor. Sabit etiketlerle ikinci çalışma hiç build açmazdı. Elenenler: DB'den build'leri silmek (ürünün korumasını arkadan dolanmak olurdu) ve her seferinde sample repoya yeni commit push etmek (başka repoya otomatik push).
  - **Neden ayrı dal (`e2e`)?** Senaryo 9: aynı repo ve daldaki her uygulama push'u build ediyor. `main`'e bağlı gerçek bir uygulama da bozuk senaryo commit'lerini build ederdi. Betik, aynı dalda `e2e-` önekli olmayan bir uygulama görürse çalışmayı reddediyor.
  - Node, Windows'ta `*.localhost`'u çözemiyor (`ENOTFOUND`). Tarayıcılar bunu kendileri çözüyor. Betik `node:http`'ye özel bir `lookup` veriyor; `Host` başlığı doğru kalıyor.
  - Başarısız deploy denenirken uygulamaya 250 ms'de bir istek atılıyor; eski sürümün hepsine cevap vermesi şart.
- **Canlı sonuçlar (2026-12-02, incelemeden sonraki koşu):**
  - `pnpm e2e` 122 sn'de geçti.
    - `good-next`, `good`'un yerine geçerken 43 isteğin 43'ü cevap aldı (40'ı eskiden, 3'ü yeniden).
    - `bad-health` ve `crash` reddedilirken 269 isteğin hepsine eski sürüm cevap verdi; ikisinin deployment satırı da `failed`.
    - `bad-build` için deployment açılmadı.
    - Rollback'ten sonra tek aktif deployment rollback'in kendisi, `good-next` ise `superseded`.
    - Art arda iki push'ta ilk build `cancelled` oldu ve hiç deployment almadı.
  - `pnpm e2e --measure` (10 tur, 281 sn):
    - İlk deploy ortancası **12.8 sn** (10.8–15.2).
    - Güncelleme ortancası **11.2 sn** (10.7–15.3).
    - Push'tan yayına ortanca **11.2 sn** (10.6–15.1).
    - Aralıklar iç içe; ilk deploy'un neden biraz daha yavaş olduğu ölçülmedi.
    - İlk koşudaki "sağlık kontrolü yüzünden iki küme" açıklaması incelemede yanlış çıktı ve kaldırıldı.
  - Webhook yanıtı p95 **19 ms** (1.2'deki entegrasyon testi, 50 push).
  - Worker build ortasında `docker kill` ile öldürüldü ve yeniden başlatıldı. Build 67 sn sonra `failed (building): worker lost` oldu (heartbeat 60 sn + reaper'ın dakikalık turu).
- **İnceleme ve denetimin yakaladıkları (düzeltildi):**
  - README "kesinti yok" diyordu ama istekler yalnızca bozuk sürüm denenirken sayılıyordu. Artık gerçek geçiş sırasında da sayılıyor.
  - Rollback ve bozuk deploy'larda deployment satırları doğrulanmıyordu.
  - Webhook'un `builds: 0` yanıtı (tekrar koruması) beş dakikalık bir zaman aşımı olarak görünürdü; artık hemen hata.
  - Tek bir 5xx ya da kopan bağlantı bütün koşuyu bitiriyordu; artık bekleme sürüyor.
  - Betiğin build bekleme süresi worker'ınkinden kısaydı (5 dk < 600 sn + 60 sn).
  - **Güvenlik:**
    - `LIMAN_PUBLIC_URL` localhost değilse `https` zorunlu; çerez düz metin gitmesin.
    - `.env` artık `process.env`'e yüklenmiyor.
    - `git ls-remote` yalnızca PATH ve HOME gibi değişkenlerle, istem kapalı ve 30 sn zaman aşımıyla çalışıyor.
    - README ve `.env.example` çerezin nasıl korunacağını anlatıyor.
- **Ölçümün sınırı:** Push'tan yayına süresi webhook'un gönderildiği andan başlıyor; GitHub ve smee gecikmesi dahil değil. 1.5'teki gerçek push denemesi ~10 sn'ydi, yani fark küçük. Ölçümler Windows + Docker Desktop'ta, temel imaj önceden çekilmişken yapıldı; VPS'te Faz 4'te yeniden ölçülecek.
- **Demo videosu ve ekran görüntüleri:** Enes'in kararıyla (2026-12-02) yapılmıyor. README'deki yer tutucu kaldırıldı. Projeyi anlatan kanıt e2e çıktısı ve ölçümler.
- **Elle build eksikti:** ROADMAP §10'daki `POST /api/apps/:id/builds` hiçbir alt bölümün kutucuğunda yoktu. Yeni uygulama ancak ilk push'ta deploy oluyordu, geçici bir hatayla düşen build de aynı commit için yeniden denenemiyordu. 1.7'de yazıldı.
- **Kırılgan noktalar:**
  - e2e CI'da çalışmıyor; gerçek stack, GitHub App ve oturum çerezi istiyor. Kırılırsa ancak elle çalıştırınca fark edilir.
  - Oturum çerezi `.env`'de düz metin duruyor (git'e girmiyor). Çıkış yapınca geçersiz oluyor.
  - Silinen e2e uygulamalarının imajları registry'de birikiyor; temizliği Faz 3'te.

### 1.7 Elle build

- 1.6'dan sonra eklendi (Enes'in onayıyla). §10'daki uç hiçbir alt bölümün kutucuğunda yoktu. Bu yüzden Application-Tracking-System eklendiğinde push gelene kadar 404 verdi.
- `POST /api/apps/:id/builds` (`routes/manual-build.ts`) şu sırayla çalışıyor:
  - Oturum, Origin ve sahiplik kontrolü yapılıyor. Uygulama `deleting` ise 409, kurulum askıda ya da kaldırılmışsa 409 dönüyor.
  - Hız sınırına bakılıyor. 429 dönerse GitHub'a hiç gidilmiyor.
  - GitHub'a önce repo ID'siyle soruluyor. Kayıtlı ad yalnızca gösterim için; repo yeniden adlandırılırsa o ad başka bir repoya ait olabilir. Repo kurulumdan çıkmışsa 409 dönüyor.
  - Sonra dalın başı alınıyor. Dal yoksa ya da yeniden adlandırılmışsa 409, GitHub hata verirse 502 dönüyor.
  - Son olarak tek transaction'da uygulama satırı kilitleniyor ve `manual` build ekleniyor. Yanıt 202 ve build'in kendisi.
- **Ortak kod:** kuyruktaki build'leri iptal etme, çalışan build'leri toplama, yeni build ekleme ve commit sonrası bayrak ile kuyruk adımları `builds/enqueue.ts`'e taşındı. Push da elle build de aynı iki fonksiyonu çağırıyor, yani §8'deki senaryo 1–3 iki yolda da aynı. Webhook testleri değişmeden geçti.
- **Tekrar koruması:** yalnızca `trigger = 'push'` build'lere bakıyor. Elle build aynı commit'i bilerek yeniden build edebiliyor; zaten amaç bu.
- **Hız sınırı:** sayaç `hitRateLimit`'e ayrıldı. Giriş limiti hâlâ IP'ye göre middleware olarak çalışıyor. Elle build'de anahtar `app.id` ve sayım sahiplik kontrolünden sonra yapılıyor; böylece başkası senin uygulamanın penceresini harcayamıyor.
  - Onaylanan plan `rateLimit`'e `key(req)` seçeneği eklemekti. Ancak anahtar sahiplik kontrolünden sonra belli oluyor, bu kontrol de DB'ye bakıyor. Bu yüzden middleware yerine fonksiyon olarak çağrılıyor.
  - GitHub hata verse de pencere harcanmış oluyor. Bu bilerek böyle bırakıldı: art arda tıklamalar GitHub'a gitmiyor.
- **GitHub:** `getBranch` artık başındaki commit'in mesajını ve yazarını da döndürüyor (`BranchHead`). Yazar, commit bir GitHub hesabına bağlıysa login, değilse git'teki ad. Mesaj push'taki gibi 2000 karakterde kesiliyor.
- **Panel:** Builds bölümünde "Build now" düğmesi var ve yeni build'in sayfasına gidiyor. 409'da API'nin mesajı, 429 ve 502'de kendi açıklaması gösteriliyor. Uygulama `deleting` iken düğme kapalı.
- **Testler:**
  - Entegrasyon testleri (18): gerçek Postgres ve Redis ile çalışıyor; GitHub sahte, kuyruk kaydedici.
  - Panel testleri (5).
  - e2e'de yeni "manual" akışı: push olmadan yayına çıkıyor, 10 sn içinde ikinci istek 429 alıyor, aynı commit yeniden build edilip tek aktif deployment oluyor. Gerçek stack'te bütün e2e 164 sn'de geçti.
- **İnceleme ve denetimin yakaladıkları (düzeltildi):**
  - **Dal değişikliğiyle yarış:** GitHub çağrıları sürerken dal PATCH ile değişirse eski dalın commit'i build edilip yeni dalın push build'ini iptal edebiliyordu. Artık kilit altında dal ve repo yeniden kontrol ediliyor; değiştiyse 409 dönüyor.
  - **Kurulum askıya alınırsa:** kurulum da artık kilit altında yeniden kontrol ediliyor (`FOR KEY SHARE`, uygulama oluştururken olduğu gibi).
  - **Testsiz kontroller:** transaction içindeki `deleting`, dal ve askı kontrollerini hiçbir test çalıştırmıyordu. Testlere GitHub çağrısı sırasında değişiklik yapan bir kanca eklendi.
  - **SHA biçimi:** GitHub'dan gelen SHA artık push'taki gibi 40 hex karakter olarak doğrulanıyor. Worker zaten kontrol ediyordu, ama iki yol aynı davransın.
  - **Yazar adı:** 255 karakterde kesiliyor; ortak fonksiyonda olduğu için push için de geçerli.
  - **502 mesajı:** 502'de de pencere harcanıyor. Panel "birkaç saniye bekleyip tekrar dene" diyor.
  - e2e'de yanlış fonksiyonun üstünde kalan bir yorum düzeltildi.
- **Kırılgan noktalar:**
  - Hız sınırı uygulama başına; kullanıcı başına bir sınır yok. Her istek en fazla 10 sayfa repo listesi ve 1 dal sorgusu yapıyor. Aynı kurulumdaki birçok uygulamaya paralel istek atan biri, kurulumun saatlik 5000'lik GitHub kotasını tüketebilir ve kota bitince push build'leri de etkilenir. Kullanıcılar izin listesiyle sınırlı olduğu için etkisi düşük. Park alanındaki "GitHub'a giden uçlarda kullanıcı başına hız sınırı" maddesine bağlı.
  - Elle build dalın o anki başını build ediyor. Push webhook'u gecikmişse aynı commit hem elle hem push ile build edilebilir. Zararsız: ikincisi birincinin kuyruktaki hâlini iptal ediyor ya da ona bayrak yazıyor.

## Faz 0 — İskelet · `v0.1.0`

Faz 0'ın sonunda Liman'da henüz build ya da deploy yok. Bu fazda bunların duracağı zemin kuruldu: monorepo, ortak paket, yerel compose ortamı, veritabanı şeması, yapılandırma ve loglama, GitHub App, giriş ve oturum, kurulumlar ve repo listesi, panel iskeleti, CI ve dokümantasyon. `pnpm stack:up` ile bütün servisler ayağa kalkıyor. GitHub ile giriş yapınca App kurulup panelde repolar listeleniyor. İzin listesinde olmayan bir hesap giremiyor. Bütün bunlar CI'da 372 testle kontrol ediliyor.

### Ne yapıldı, neden böyle

**Monorepo ve araçlar (0.1, ADR-0001)**

- Tek repo, pnpm workspaces: `apps/api`, `apps/worker`, `apps/web`, `packages/shared`, `packages/db`. Bir durum adı ya da hata kodu tek PR'da değişiyor ve TypeScript bütün tüketicileri birlikte kontrol ediyor. pnpm'in katı `node_modules` yapısı sayesinde panel `pg`'yi göremiyor.
- Sürümler sabit:
  - Node 26: `.nvmrc`, `engines` ve `pnpm-workspace.yaml`'daki `engineStrict` ile.
  - pnpm: `packageManager` ile.
  - Bağımlılıklar `^` olmadan tam sürümle yazılıyor ve `--frozen-lockfile` ile kuruluyor.
  - Kurulum betikleri varsayılan olarak kapalı; yalnızca esbuild'inki çalışıyor.
- TypeScript strict (`noUncheckedIndexedAccess` dahil) tek bir temel yapılandırmadan geliyor. ESLint `strictTypeChecked` ile çalışıyor ve `any` kullanımı hata veriyor. Vitest `projects` ile her paketi kendi ortamında çalıştırıyor. Prettier'ı CI denetliyor.
- Turborepo/Nx elendi: beş paketlik bir repoda `pnpm -r` yetiyor. Ayrı repolar da elendi: her şema değişikliği üç ayrı PR olurdu.

**Ortak paket (0.2)**

- `@liman/shared` şunları içeriyor:
  - durum sabitleri; API'nin ve worker'ın iptal edebileceği durumlar ayrı listelerde,
  - subdomain doğrulayıcı,
  - env şemaları,
  - API hata biçimi,
  - env ayrıştırma yapı taşları.
- Paket Node'da da tarayıcıda da çalışıyor. Bu yüzden env değer sınırı `TextEncoder` ile byte cinsinden ölçülüyor.
- Doğrulayıcı hata fırlatmıyor, sebep kodu dönüyor (`reserved`, `punycode_prefix`…); API ve panel aynı kodu kullanıyor. `xn--` önekleri, benzer görünen adlara karşı reddediliyor.
- Geliştirmede shared ve db kaynaktan okunuyor (`liman-source` export koşulu), önce build gerekmiyor. api ve worker üretimde `dist/` kullanıyor; panel shared'ı her zaman kaynaktan paketliyor.

**Yerel ortam (0.3)**

- Tek geliştirme imajı api, worker, web ve migrate'i çalıştırıyor. Kod `docker compose watch` ile senkronlanıyor, çünkü Windows'ta bind mount dosya değişikliklerini konteynere bildirmiyor. Konteynerler `node` kullanıcısıyla çalışıyor.
- İki ağ var: `liman-internal` (Liman'ın kendi servisleri) ve `liman-apps` (Faz 1'deki kullanıcı uygulamaları, Traefik ve worker). Dışarı açık tek port Traefik'in 80'i, geri kalanı host'ta `127.0.0.1`'e bağlı.
- api ve worker, postgres ile redis sağlıklı olana ve tek seferlik `migrate` başarıyla bitene kadar başlamıyor.

**Veritabanı (0.4, ADR-0018)**

- Bölüm 7'deki 9 tablo Drizzle ile ayrı bir `packages/db` paketinde. Paketi yalnızca api ve worker kullanıyor.
- Durum alanları enum değil, `text` + `CHECK`; değerler shared'daki sabitlerden geliyor.
- "Uygulama başına tek aktif deployment" kuralını kısmi unique index (`WHERE status = 'active'`) sağlıyor. İki eşzamanlı `active` eklemesinde ikincisi `23505` alıyor; bunu bir eşzamanlılık testi doğruluyor.
- Biçimleri DB de zorluyor:
  - `token_hash` hex SHA-256,
  - `value_enc` `v1:` önekli,
  - `image_ref` digest'li.

  Bileşik FK, deployment'ı yalnızca kendi uygulamasının build'ine bağlıyor.

**Yapılandırma ve loglama (0.5)**

- api ve worker açılışta env'i Zod ile doğruluyor. Hatalı bir değerde süreç dinlemeye başlamadan `exit 1` ile kapanıyor; mesajda yalnızca değişken adı geçiyor, değer asla geçmiyor.
- Express 5 ve pino JSON log kullanılıyor. Her isteğin bir kimliği var (`X-Request-Id`). Dışarıdan gelen bir kimlik yalnızca güvenli biçimdeyse kabul ediliyor, log enjeksiyonu yapılamıyor.
- Gizli başlıklar `[redacted]` yazılıyor. Sorgu dizesi hiç loglanmıyor. DB hatalarından yalnızca hata kodu ve kısıt adı yazılıyor, SQL parametreleri yazılmıyor.

**GitHub App (0.6, ADR-0002)**

- Geliştirme App'i `liman-dev-06`. Yetkileri yalnızca Contents ve Metadata read, abone olduğu olay `push`. Kurulum adımları `docs/github-app-setup.md`'de.
- OAuth App elendi:
  - `repo` kapsamı bütün repolara okuma-yazma verir,
  - repo seçilemez,
  - token saklanmak zorunda kalır,
  - her repoya ayrı webhook gerekir.
- "Request user authorization during installation" kapalı. Açık olsaydı Setup URL devre dışı kalır ve callback `state`/PKCE'siz bir akışa açılırdı.
- smee kanalı açıldı. İstemciyi çalıştırmak 1.2'ye kaldı: hedef uç olmadan her teslimat 404 alırdı.

**Kimlik (0.7, ADR-0003)**

- Giriş GitHub App kullanıcı yetkilendirmesiyle yapılıyor (web akışı + PKCE S256). `state` ve verifier tek bir httpOnly çerezde 10 dakika duruyor. `state` sabit zamanlı karşılaştırılıyor; tutmazsa GitHub'a hiç gidilmiyor.
- İzin listesi numerik GitHub ID'yle tutuluyor. Listede olmayan bir hesap için `users` satırı bile açılmıyor. Listeden çıkarılan birinin açık oturumu bir sonraki istekte düşüyor.
- Oturum:
  - 32 bayt rastgele token; DB'de yalnızca SHA-256 hash'i duruyor.
  - Süre sabit, kullanımla uzamıyor.
  - Çerez httpOnly, SameSite=Lax; üretimde ayrıca Secure ve `__Host-` önekli.
- Kardeş subdomain'ler aynı site sayıldığından SameSite yetmiyor. `/api` altındaki her yazma isteğinde `Origin` birebir eşleşmeli, yoksa 403.
- Giriş ucunda Redis'te hız sınırı var: IP başına dakikada 10, IPv6'da /64 başına. Redis yoksa istek 500 alıyor; sınır atlanmıyor.

**Kurulumlar ve repolar (0.8, ADR-0002)**

- Setup dönüşündeki `installation_id`'ye güvenilmiyor; tarayıcı yeniden girişe yönlendiriliyor. Callback kullanıcının kendi token'ıyla `GET /user/installations` çağırıyor ve listeyi tek transaction'da senkronluyor. Liste sıralı işleniyor, böylece iki eşzamanlı giriş deadlock'a düşmüyor.
- Kullanıcı token'ı yalnızca `withUser` bloğunda yaşıyor ve blok nasıl biterse bitsin GitHub'da iptal ediliyor.
- App JWT `node:crypto` ile RS256 imzalanıyor. Installation token'ları süreç belleğinde, bitişe 5 dakika kalana kadar tutuluyor ve yalnızca `metadata: read` yetkisi taşıyor.
- Repo erişimi kurulumun kendi listesinden kontrol ediliyor (`findInstalledRepo`). Installation token herhangi bir public repoyu okuyabildiği için `GET /repositories/:id` bu kontrolde kullanılamaz.
- Hata kodları:
  - 401: oturum yok
  - 403: başkasının kurulumu
  - 404: kurulum yok
  - 409: kurulum askıda
  - 502: `upstream_failed`

  Hepsi Bölüm 10'a eklendi.

**Panel (0.9, ADR-0019)**

- React, Vite, TanStack Query, Tailwind ve React Router kullanılıyor; testler Vitest, jsdom ve Testing Library ile.
- Oturum kapısı router'ın dışında: 401 gelince hangi yoldaysan giriş sayfası açılıyor.
- Panel ile API aynı origin'de, bu yüzden CORS gerekmiyor. Her cevap shared şemasıyla doğrulanıyor.
- 401'de ve çıkışta önce havadaki istekler iptal ediliyor, sonra önbellek temizleniyor. Geç gelen bir `/api/me` kullanıcıyı geri getiremiyor; bunu bir race testi doğruluyor.

**CI (0.10, ADR-0020)**

- İki job var:
  - `check`: lint, typecheck, format, Testcontainers dahil bütün testler ve build.
  - `audit`: `pnpm audit --prod --audit-level high`, ayrıca haftada bir.
- Action'lar SHA ile sabitli, token salt okunur.
- main dal koruması:
  - PR zorunlu,
  - iki check yeşil olmalı ve dal güncel olmalı (strict),
  - kurallar adminlere de uygulanıyor,
  - force push ve dal silme kapalı.
- Merge'ler squash: main'de her alt bölüm tek commit. Concurrency ayarı PR'da eski çalışmayı iptal ediyor, main'de her commit'i ayrı çalıştırıyor.

**Dokümantasyon (0.11)**

- ADR-0001 yazıldı ve README iskeleti tamamlandı: CI rozeti, "How it works", faz tablosu, Uygulama Sözleşmesi, doküman linkleri.
- ADR'yi kodla karşılaştırırken iki gerçek hata çıktı ve düzeltildi:
  - pnpm 12 `.npmrc`'deki `engine-strict`'i okumuyordu,
  - api'nin `watch` listesinde `packages/db/src` yoktu.

**İncelemelerin yakaladıkları.** Fazın en öğretici kısmı bu oldu; her biri gerçek ortamda ya da bir testle doğrulandı:

- `Location` başlığından ve DB hatalarından loga sır sızıyordu.
- Installation token, kuruluma eklenmemiş public repoları da okuyabiliyordu.
- Eşzamanlı senkronlar deadlock'a düşüyordu.
- Panelde arka plan yenilemesi hata verince yüklü liste kayboluyordu.
- CI concurrency ayarı main'deki çalışmaları iptal ediyordu.
- `engine-strict` etkisizdi.

### Kırılgan noktalar (Faz 1'e devredenler)

**Güvenlik**

- Traefik paneli `api.insecure: true` ile konteyner ağında kimlik doğrulamasız açık, Traefik de `liman-apps` ağında. İlk kullanıcı uygulaması bu ağa girmeden kapatılmalı (park alanında).
- Docker socket'in `:ro` bağlanması API çağrılarını kısıtlamıyor; socket'e erişen her süreç host'ta root sayılır. Faz 1'de worker da erişecek (ADR-0006).
- Clickjacking koruması yok. Faz 1'deki ilk durum değiştiren düğmeyle birlikte `frame-ancestors 'none'` gelmeli (park alanında).
- smee kanal sayfası gövdeyi imzasıyla gösteriyor. `X-GitHub-Delivery` imzanın kapsamında değil, bu yüzden tekrar oynatmaya karşı commit bazlı idempotency 1.2'de değerlendirilecek.
- `trust proxy = 1` önde tek vekil olduğunu varsayıyor; Faz 2'de hop sayısı yeniden kontrol edilmeli. API önünde Traefik olmadan çalışırsa hız sınırı atlatılabilir.
- Redaction yol tabanlı. Loga nesnenin tamamı değil, seçilmiş alanlar yazılmalı. Sorgu dizeleri ve DB parametreleri sır taşıyabilir.
- `audit` yalnızca üretim bağımlılıklarındaki high/critical açıklara bakıyor. Bir PR kendi `ci.yml`'ini çalıştırdığı için `.github/` değişiklikleri merge'den önce elle okunmalı.

**Veri ve senkron**

- GitHub'da erişimini kaybeden kullanıcının, app bağlı kurulum satırı silinmiyor. Faz 1'de "erişim kaybedildi" işareti düşünülecek.
- `POST /api/apps` senkronla aynı anda çalışırsa RESTRICT hatası girişi 500'e düşürebilir; bunun testi yazılmalı. App oluşturma da `findInstalledRepo` kullanmalı.
- Kurulum bilgisi yalnızca giriş anındaki kadar güncel. Webhook senkronu 1.2'de.
- Faz 1'de claim, `heartbeat_at`'i hemen set etmeli; yoksa reaper o build'i görmez.
- Durum listeleri hem TypeScript'te hem DB `CHECK`'lerinde var. Liste değişince migration da üretilmeli. Uygulanmış bir migration düzenlenmez, değişiklik yeni bir migration olur. RESTRICT ihlali `23001` koduyla döner.

**Geliştirme ortamı**

- Yeni bir paket eklenince `dev.Dockerfile`'daki kopyalama satırları ve compose `watch` listesi elle güncellenmeli. CI geliştirme imajını derlemiyor, bu yüzden `pnpm stack:up` elle denenmeli.
- `liman-source` koşulunu tanımayan bir araç shared'ı `dist/`'ten okumaya çalışır.
- Panelin `apiErrorSchema`'sı katı bir enum. API ile shared'daki hata kodları birlikte güncellenmeli.
- Repo listesi GitHub'ın offset sayfalamasını kullanıyor; sayfalar arasında bir repo kaybolabilir.
- Stack dolu bir `.env` ve `secrets/app.pem` olmadan kalkmıyor. Testler Docker istiyor.
- README'deki faz tablosu ve Uygulama Sözleşmesi elle güncelleniyor; ikincisi ROADMAP Bölüm 3'ün kopyası.

### Kontrol soruları

**GitHub App ile OAuth App farkı ne, neden App seçtik?**
OAuth App kullanıcı adına çalışır. `repo` kapsamı kullanıcının bütün repolarına okuma-yazma verir ve token'ın saklanması gerekir. GitHub App ise kurulumla çalışır: kullanıcı hangi repoları vereceğini kendisi seçer, yetkiler ince ayarlıdır (bizde yalnızca Contents ve Metadata read). Erişim, en fazla 1 saat geçerli installation token'larıyla yapılır ve kurulu bütün repolar için tek merkezi bir webhook vardır. Daha az yetki, saklanan sır yok, tek webhook.

**Setup dönüşünde gelen `installation_id`'ye neden güvenmiyoruz?**
Değer URL'den geliyor, yani herkes `?installation_id=<başkasınınki>` ile bu adresi açabilir. GitHub bu dönüşü imzalamaz. Kaydedersek başkasının kurulumunu kendimize bağlamış oluruz. Bu yüzden setup ucu hiçbir şey yazmıyor, tarayıcıyı yeniden girişe yolluyor. Callback, kullanıcının kendi token'ıyla GitHub'a "bu kullanıcı hangi kurulumlara erişebiliyor?" diye soruyor ve yalnızca o listeyi kaydediyor. App JWT ile doğrulama elendi, çünkü organizasyon kurulumunda kullanıcının orada yetkisi olup olmadığını göstermiyor.

**Oturum çerezi neden httpOnly? SameSite=Lax neyi engeller, neyi engellemez?**
httpOnly çereze JavaScript erişemez. Bir XSS açığı olsa bile oturum token'ı çalınıp başka yerden kullanılamaz.

SameSite=Lax neyi engeller:
- Çerez başka sitelerden gelen POST, `fetch` ve iframe isteklerinde gönderilmez. Klasik CSRF (başka bir sitedeki gizli form) bu yüzden çalışmaz.

Neyi engellemez:
- Üst seviye GET gezinmelerinde (bir linke tıklamak) çerez yine gönderilir. Bu yüzden GET hiçbir şeyi değiştirmemeli.
- Kardeş subdomain'ler (`app.alanadi.com` ve `liman.alanadi.com`) aynı **site** sayılır, oradan gelen istek de çerezi taşır. Kullanıcı uygulamaları kardeş subdomain'de çalıştığı için `/api` altındaki her yazma isteğinde `Origin` başlığını birebir kontrol ediyoruz.
- Clickjacking'i de engellemez; o, `frame-ancestors` ile çözülür.

**Ortam değişkenlerini açılışta doğrulamak neden önemli?**
Hata en erken ve en açık yerde çıkıyor. Eksik ya da hatalı bir değerle süreç hiç başlamıyor ve mesaj hangi değişkenin sorunlu olduğunu söylüyor. Doğrulama olmasaydı hata saatler sonra, o değeri ilk kullanan istekte ortaya çıkardı: yarım kalmış bir build, anlamsız bir 500 ya da yanlış bir varsayılanla sessizce çalışan güvenlik ayarı. Mesajda değer değil yalnızca değişken adı yazıyor, çünkü değer bir parola olabilir.
