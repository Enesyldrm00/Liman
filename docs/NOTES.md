# Liman — Notlar

Faz özetleri ve mülakat hazırlığı. Alt bölüm notları önce "Taslak notlar" altında birikir, faz sonunda (`/faz-kapat`) faz bölümüne işlenir.

## Taslak notlar

Faz 2 alt bölümlerinin notları burada birikecek.

## Faz 1 — Docker ile Çalışan Ürün · `v0.2.0`

Faz 1'in sonunda Liman gösterilebilir bir ürün. Panelden bir repo ve dal seçip uygulama oluşturuyorsun. O dala push atınca Liman commit'i çekiyor, repodaki `Dockerfile` ile imajı build ediyor, registry'ye koyuyor ve konteyneri `<subdomain>.localhost` adresinde yayına alıyor. Build logu panelde canlı akıyor. Yeni sürüm ancak sağlık kontrolünden geçerse trafiği alıyor; geçmezse eski sürüm çalışmaya devam ediyor. Deploy geçmişinden rollback ve redeploy yapılabiliyor. "Build now" ile push beklemeden build başlatılabiliyor. Gerçek stack'te push'tan yayına ortanca süre 11,2 sn. CI'da 956 test çalışıyor; uçtan uca senaryoların hepsi `pnpm e2e` ile gerçek stack'te geçiyor.

### Ne yapıldı, neden böyle

**Uygulama yönetimi (1.1)**

- Uçlar: uygulama CRUD'u ve env. Oluştururken kurulumun sahibi, repo ve dal GitHub'dan kontrol ediliyor. Repo, kurulumun kendi listesinde ID ile aranıyor; `GET /repositories/:id` her public repoyu da bulurdu (ADR-0002). Eşleşme için yalnızca `repo_id` saklanıyor, ad yalnızca gösterim için.
- Subdomain yarışını DB'deki unique kısıt çözüyor: 5 eşzamanlı istekten tam biri 201 alıyor. Panelin kendi host'u ve rezerve adlar alınamıyor.
- Env AES-256-GCM ile şifreleniyor: değer başına rastgele nonce, `v1:` öneki, AAD = `app_id:key`. Böylece şifreli bir değer başka bir uygulamaya ya da anahtara taşınamıyor. Değerler API'den hiç geri dönmüyor. PUT bütün listeyi alıyor; boş gelen değer eskisini koruyor.
- Silme: koşullu güncellemeyle `active → deleting`, commit'ten sonra `cleanup-app` işi, 202. Tekrar çağırmak güvenli; API commit ile kuyruk arasında çökerse silmeyi tekrarlamak yetiyor.
- 0.8'den kalan bir yarış gerçek çıktı: READ COMMITTED'da `DELETE … WHERE NOT EXISTS` eşzamanlı eklenen uygulamayı görmüyordu. Önce `FOR UPDATE` ile kilitleyip sonra silmek çözdü.

**Webhook (1.2, ADR-0021)**

- Uç, Origin kontrolünden ve oturumdan önce bağlanıyor; tek kanıt HMAC imzası. İmza ham gövde üzerinde, biçim kontrolü ve `timingSafeEqual` ile doğrulanıyor. İmza geçmeden hiçbir şey ayrıştırılmıyor ya da yazılmıyor. Sıkıştırılmış gövde gövde okunmadan reddediliyor.
- Push: eşleşen her `active` uygulamaya bir build açılıyor (senaryo 9). Delivery kaydı, kuyruktaki eski build'lerin iptali ve yeni build tek transaction'da. Çalışan build'lere iptal bayrağı ve kuyruğa ekleme commit'ten sonra yapılıyor.
- Tekrar koruması: aynı uygulama ve commit için push kaynaklı bir build varsa yenisi açılmıyor. Delivery kimliği imzanın kapsamında değil; imzalı bir gövde yeni kimlikle tekrar gönderilebilirdi.
- Kurulum olayları: `suspend`/`unsuspend` işaretleniyor. `deleted`, uygulaması olan kurulumu silmiyor, askıda gibi işaretliyor; uygulamalar çalışmaya devam ediyor.
- Yanıt p95 19 ms (hedef 200 ms); uç yalnızca DB ve Redis'e yazıyor.

**Worker ve durum makinesi (1.3, ADR-0004, ADR-0005, ADR-0006)**

- Her geçiş tek bir koşullu `UPDATE`. 0 satır dönerse build başkasınındır ve worker ona dokunmuyor. Claim `heartbeat_at`'i aynı ifadede yazıyor.
- Heartbeat 10 sn'de bir. Reaper ve reconciler dakikada bir çalışıyor: heartbeat'i 60 sn'den eski build `failed (worker lost)` oluyor, 30 sn'den eski `queued` build'in işi yeniden ekleniyor. İş kimliği build kimliği olduğu için tekrar eklemek zararsız.
- İptal bayrağı saniyede bir kontrol ediliyor; iptal ya da zaman aşımında alt sürecin bütün ağacı öldürülüyor. SIGTERM'de yeni iş alınmıyor.
- Clone: her build yalnızca o repoya ve `contents: read`'e kısıtlı yeni bir token alıyor ve clone'dan sonra iptal ediyor. Token git'e header olarak veriliyor; URL'de ve argümanda yok. Tek commit SHA ile çekiliyor.
- Build: kökteki `Dockerfile`, `--no-cache`, Liman label'ları. İmaj digest ile kaydediliyor; deploy etiketle değil digest ile yapılıyor.
- Build'ler host'un Docker socket'i üzerinden çalışıyor. Bu, host'ta root demek; bilinçli ve geçici bir risk (ADR-0006). Faz 2'de Buildah ile kalkıyor.

**Canlı log (1.4, ADR-0007)**

- Worker her satıra build içinde artan bir `seq` veriyor. Satırlar önce `build_logs`'a yazılıyor, **ancak sonra** Redis'e yayınlanıyor. Yazılamayan satır yayınlanmıyor.
- SSE ucunun sırası: abone ol → tablodan `Last-Event-ID` sonrasını oku → bekleyenleri `seq` ile ayıklayarak gönder → canlı akış. Bu sıra boşluk ve tekrar bırakmıyor; testte 4 istemci farklı anlarda bağlanıp 1–400 arası satırların hepsini eksiksiz ve tekrarsız aldı.
- Maskeleme satır kesilmeden önce yapılıyor; çok satırlı değerlerin her satırı ayrıca maskeleniyor.
- WebSocket elendi: akış tek yönlü, SSE yeniden bağlanmayı ve `Last-Event-ID`'yi tarayıcıda hazır veriyor.

**Deploy (1.5, ADR-0008, ADR-0009)**

- Konteyner `liman-apps` ağında açılıyor: 256 MB bellek, 0.5 CPU, 256 pids, privileged yok, `no-new-privileges`, yetkilerin çoğu düşürülmüş.
- Sağlık kontrolünü worker yapıyor: 2 sn'de bir istek, 60 sn içinde art arda 3 başarılı yanıt. Konteyner erken çıkarsa beklenmiyor; çıkış kodu ve son 50 satır build loguna yazılıyor.
- Trafik geçişi: Traefik dosyası atomik yazılıyor → worker Traefik API'sinden yeni rotanın yüklendiğini görüyor → DB transaction'ı → **ancak sonra** eski konteyner duruyor. DB kaydı alınamazsa eski rota geri yazılıyor.
- Uygulama başına Postgres advisory lock ve eskime kontrolü (senaryo 4).
- Rollback ve redeploy build yapmıyor, imajı digest'iyle yeniden çalıştırıyor. Env yalnızca çalışma zamanında veriliyor, bu yüzden rollback env'i geri almıyor (ADR-0009).
- `cleanup-app` konteynerleri, rotayı ve en son uygulama satırını siliyor. Worker açılışta DB'deki aktif deployment'larla çalışan konteynerleri eşitliyor.

**Testler, ölçüm (1.6)**

- Bölüm 14'teki zorunlu senaryoların hepsinin testi 1.1–1.5'te yazılmıştı.
- `liman-sample-app` senaryoları etiketlerle tutuluyor (`good`, `good-next`, `bad-health`, `bad-build`, `crash`); SHA'ları değişmiyor.
- `pnpm e2e` imzalı sahte webhook gönderiyor; clone, build, registry, konteyner ve Traefik gerçek. Her koşuda yeni bir uygulama açıyor, çünkü tekrar koruması aynı commit'i ikinci kez build etmiyor. Gerçek uygulamaları etkilememek için ayrı `e2e` dalı kullanıyor.
- Ölçümler: ilk deploy ortancası 12,8 sn, güncelleme 11,2 sn, push'tan yayına 11,2 sn. Sürüm geçişlerinde ve bozuk sürüm denemelerinde gelen isteklerin hepsine cevap verildi. Worker `docker kill` ile öldürülünce build 67 sn sonra `failed (worker lost)` oldu.
- Demo videosu ve ekran görüntüleri Enes'in kararıyla yapılmadı (2026-12-02).

**Elle build (1.7)**

- §10'da tanımlı olan `POST /api/apps/:id/builds` hiçbir alt bölümün kutucuğunda yoktu; 1.6'dan sonra eklendi. Yeni uygulama ilk push'u beklemeden yayına çıkabiliyor, geçici bir hatayla düşen build aynı commit için yeniden denenebiliyor.
- Kuyruk ve iptal mantığı push ile ortak modüle (`builds/enqueue.ts`) taşındı; iki yol aynı kuralları izliyor.
- Uygulama başına 10 sn'de 1 istek, sahiplik kontrolünden sonra sayılıyor. GitHub çağrıları sürerken dal, repo ya da kurulum değişirse kilit altındaki ikinci kontrol 409 dönüyor.

**İncelemelerin yakaladıkları.** Fazın en değerli kısmı yine bu oldu. Her alt bölüm PR'dan önce reviewer ve güvenlik denetiminden geçti, bulguların çoğu canlı ortamda ya da bir testle yeniden üretildi:

- **Kritik:** İmajdaki `traefik.*` label'larını Traefik'in Docker provider'ı rota olarak alıyordu; bir kullanıcı imajı panelin host'unu ele geçirebilirdi. İki katmanlı düzeltme: worker `traefik.enable=false` koyuyor, provider da Liman konteynerlerini dışarıda bırakıyor.
- Build'in `RUN` adımları host'a yayınlanmış Postgres ve Redis'e ulaşabiliyordu; ikisi de parolalı ve yayınsız yapıldı.
- `NET_RAW` açıktı ve uygulamalar ağda ARP sahteciliği yapabilirdi.
- Maskeleme satır kesildikten sonra yapılıyordu; uzun bir sır yarım kalıyordu.
- Geri almada 502 penceresi, kilit bağlantısı koptuğunda kilitsiz devam eden deploy, build bittikten sonra gelen heartbeat'in deploy'u iptal etmesi.
- Elle build'de dal değişikliğiyle yarış.

### Kırılgan noktalar (Faz 2'ye devredenler)

**Güvenlik (Faz 2'nin asıl işi)**

- Uygulamalar aynı Docker ağında ve birbirine erişebiliyor. Registry (`:5000`) ve VPS'teki metadata servisi de onlara açık. Kapanışı NetworkPolicy ile.
- Build host'un Docker socket'iyle çalışıyor (ADR-0006). `# syntax=` frontend'i kabul edilen risk. Build ve uygulama başına disk sınırı yok.
- Env değerleri host diskinde konteyner yapılandırmasında düz metin duruyor.
- Clickjacking başlıkları yalnızca Traefik'te; K8s'te Middleware kaynağı olarak yeniden yazılmalı.
- Kullanıcı başına GitHub hız sınırı yok; elle build aynı kurulumun saatlik GitHub kotasını tüketebilir (Enes: şimdilik gerek yok).

**Veri ve akış**

- Worker'ın DB'ye yazamadığı log satırları kalıcı kayboluyor. Akış sınırı API süreci başına; birden çok kopyada çarpılıyor.
- Tekrar koruması yüzünden aynı commit'i yeniden push etmek ya da dalı eski bir commit'e geri almak build açmıyor; yol elle build ya da rollback.
- GitHub'ın "Redeliver"ı aynı delivery kimliğini kullanıyor ve `duplicate` alıyor.
- Kaldırılıp yeniden kurulan App yeni kurulum kimliği alıyor; eski kuruluma bağlı uygulamalar yeniden oluşturulmalı.
- `webhook_deliveries` ve registry'deki imajlar birikiyor; temizlik Faz 3'te.
- Rota yüklemesi Traefik API'sine bağlı; API erişilemezse deploy düşüyor ve eski sürüm kalıyor.

**Geliştirme ortamı**

- e2e CI'da çalışmıyor; gerçek stack, GitHub App ve oturum çerezi istiyor. Oturum çerezi `.env`'de düz metin.
- smee gövdeyi yeniden JSON'a çeviriyor; kaçışlı bir karakter lokalde 401'e yol açabilir.
- `group_add: ["0"]` Docker Desktop içindir; Linux host'ta socket'in grubu verilmeli. Süreç grubu ve symlink testleri yalnızca Linux'ta (CI) koşuyor.
- Ölçümler Windows + Docker Desktop'ta yapıldı; VPS'te Faz 4'te yeniden ölçülecek.

**Faz 2'ye köprü.** Worker'ın açılışta yaptığı reconcile (DB'deki istenen durum ile çalışan konteynerleri eşitlemek), Kubernetes controller'larının yaptığı işin elle yazılmış hâli. `Builder`/`Deployer` arayüzleri de K8s implementasyonları için ayrıldı (ADR-0010 Faz 2'de yazılacak).

### Kontrol soruları

**Build neden HTTP isteğinin içinde değil de kuyrukta yapılıyor?**
Bir build dakikalar sürebilir; GitHub ise webhook'a 10 saniye içinde cevap bekler, gelmezse teslimatı başarısız sayar. İstek içinde build etmek API'yi de bağlar: süreç çökerse build yarım kalır ve kimse fark etmez. Bu yüzden API yalnızca "ne yapılacak"ı DB'ye yazıp kuyruğa ekliyor (19 ms), işi ayrı bir worker yapıyor. Worker'ın eşzamanlılığı sınırlı, çökerse reaper fark ediyor, API de build'lerden etkilenmeden cevap vermeye devam ediyor.

**Webhook imzası doğrulanmazsa saldırgan ne yapabilir? Neden sabit zamanlı karşılaştırma?**
Uç internete açık. İmza olmasa herkes sahte bir push gönderip istediği uygulamada build tetikleyebilir, istediği commit'i yayına aldırmaya çalışabilir ya da sunucuyu build'lerle boğabilir. Sabit zamanlı karşılaştırma, ilk farklı baytta erken dönen `===`'in süre farkından imzanın bayt bayt tahmin edilmesini engeller. `timingSafeEqual` uzunlukları farklıysa hata verdiği için önce uzunluk kontrol ediliyor.

**İmza neden ham gövde üzerinde doğrulanmalı?**
GitHub HMAC'i gönderdiği baytların üzerinde hesaplıyor. Gövdeyi JSON'a çevirip yeniden yazarsak boşluklar, anahtar sırası ve kaçış karakterleri değişebilir; doğru bir imza tutmaz. Daha kötüsü, ayrıştırılmış nesneyi doğrulamak saldırganın kontrolündeki veriyi imzadan önce işlemek olur. Bu yüzden uç `express.raw` ile baytları alıyor, önce imzayı doğruluyor, ancak sonra ayrıştırıyor.

**Aynı repoya art arda iki push gelirse ne oluyor? 1, 2, 3 ve 4 numaralı senaryoları anlat.**
- **1 (A kuyruktayken B):** API tek transaction'da A'yı `cancelled` yapıp B'yi ekliyor. Worker A'nın işini alınca claim 0 satır dönüyor ve işi atlıyor.
- **2 (A build ediliyorken B):** A artık kuyrukta olmadığı için iptal güncellemesi 0 satır dönüyor. API Redis'e A için iptal bayrağı yazıyor; worker en geç 1 sn içinde alt süreci öldürüp A'yı `cancelled` yapıyor.
- **3 (A deploy ediliyorken B):** A iptal edilmiyor, çünkü trafik geçişinin yarısında durmak yarım bir durum bırakır. B deploy aşamasına gelince uygulama kilidini bekliyor.
- **4 (B, A'dan önce bitip yayına çıkıyor):** A deploy aşamasına gelince eskime kontrolü yapılıyor. Aktif deployment'ın build'i A'dan yeni olduğu için A deploy edilmiyor, eski kod yeninin üstüne yazılmıyor.

**Koşullu güncelleme yarışları nasıl çözüyor? Kilit kullanmadan neden yetiyor?**
Her geçiş `UPDATE … SET status = yeni WHERE id = ? AND status = beklenen` biçiminde. Postgres aynı satıra iki güncellemeyi sıraya koyar; ikincisi satırı yeniden okur, durum artık beklenen değilse 0 satır günceller. Etkilenen satır sayısı kazananı söylüyor: 1 ise geçiş senin, 0 ise başkası önce davrandı. Kilidi tutup bırakmak, bırakmayı unutmak ya da kilit tutan sürecin çökmesi gibi sorunlar yok. Tek istisna deploy aşaması: orada DB dışında da iş yapılıyor (konteyner, Traefik), bu yüzden uygulama başına advisory lock kullanılıyor. Bağlantı koparsa o kilit kendiliğinden düşüyor.

**Worker build ortasında çökerse ne olur, kim fark eder?**
Heartbeat durur. Reaper dakikada bir çalışıyor ve heartbeat'i 60 sn'den eski aktif build'leri `failed (worker lost)` yapıyor. Denemede bu 67 sn sürdü. BullMQ işi yeniden verirse claim 0 satır döndüğü için ikinci bir build başlamıyor. Deploy aşamasındaysa eski sürüm çalışmaya devam ediyor, çünkü eski konteyner yalnızca yeni sürüm kayda geçtikten sonra durduruluyor.

**API kuyruğa eklemeden çökerse build neden sonsuza kadar `queued` kalmaz?**
Build önce DB'ye yazılıyor, kuyruğa ekleme commit'ten sonra geliyor. Arada çökme olursa DB'de `queued` bir build kalıyor ama işi yok. Reconciler dakikada bir 30 sn'den eski `queued` build'leri buluyor ve işlerini yeniden ekliyor. İş kimliği build kimliğine eşit olduğu için iş zaten varsa ekleme bir şey yapmıyor. Gerçeğin kaynağı Redis değil Postgres.

**Log akışında neden SSE? Bir satırın kaybolmadığını nasıl garanti ediyoruz?**
Akış tek yönlü, sunucudan tarayıcıya. SSE düz HTTP; tarayıcı kopunca kendisi yeniden bağlanıyor ve son aldığı `id`'yi `Last-Event-ID` ile gönderiyor. WebSocket'in çift yönlülüğüne ihtiyaç yok. Garanti sıralamadan geliyor: worker satırı önce DB'ye yazıp sonra yayınlıyor; API önce kanala abone oluyor, sonra tablodan eksikleri okuyor, sonra bekleyen canlı mesajları `seq` ile ayıklayıp gönderiyor. Abonelik okumadan önce olduğu için aradaki satır kaçmıyor, `seq` ayıklaması da çiftleri atıyor. Heartbeat turu ayrıca tablodan yetişiyor.

**Yeni sürüm sağlık kontrolünden geçmezse ne oluyor? Trafik tam olarak hangi anda yeni konteynere geçiyor?**
Geçmezse yeni konteyner siliniyor; deployment ve build `failed (deploying)` oluyor. Trafik hiç değişmediği için eski sürüm cevap vermeye devam ediyor (e2e'de 243/243 istek). Trafik, sağlık kontrolü art arda 3 kez geçtikten sonra Traefik dosyası atomik olarak yeniden yazıldığında ve Traefik bu rotayı yüklediğinde geçiyor. Worker bunu Traefik API'sinden doğruluyor. Sonra DB kaydı yapılıyor ve eski konteyner ancak ondan sonra SIGTERM alıyor. Yani bir an ikisi birden çalışıyor ve istekler boşa düşmüyor.

**Neden etiket değil digest ile deploy ediyoruz?**
Etiket değişebilir bir işaretçi: aynı `:sha` etiketi yeniden push edilip başka bir imajı gösterebilir. Digest imajın içeriğinin hash'i; değişmez. Rollback "o gün yayında olan imaj"ı tam olarak geri getiriyor, registry'de etiketle oynansa bile deploy edilen bayt aynı kalıyor. Hangi build'in hangi imajı ürettiği de kayıtta kesin olarak duruyor.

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
