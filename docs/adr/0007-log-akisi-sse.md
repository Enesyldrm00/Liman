# 0007 — Log akışı: SSE ve WebSocket karşılaştırması; sıralama garantisi

- Durum: Kabul edildi
- Tarih: 2026-12-01
- Faz: 1

## Bağlam

Build çıktısı worker'da üretiliyor, kullanıcı ise panelde. Push'tan sonra build logunun panelde canlı akması gerekiyor (Faz 1 bitti tanımı). Sayfa yenilendiğinde ya da bağlantı koptuğunda hiçbir satır kaybolmamalı ve hiçbir satır iki kez görünmemeli. Worker ile API ayrı süreçler; aralarında yalnızca Postgres ve Redis var. ROADMAP Bölüm 11 adımları sayıyor. Bu ADR, adımların neden böyle olduğunu ve 1.4'te verilen ek kararları kaydediyor.

## Karar

- **Taşıma SSE (`text/event-stream`).** Akış tek yönlü: sunucudan tarayıcıya. Tarayıcının `EventSource`'u koptuğunda kendiliğinden yeniden bağlanıyor ve aldığı son olayın `id`'sini `Last-Event-ID` başlığıyla geri gönderiyor. Olay kimliği `seq` olduğu için kaldığı yerden devam etmek bedavaya geliyor. Düz HTTP olduğu için oturum çerezi, Origin kuralları ve Traefik ayrı bir ayar istemiyor.
- **Her satıra build içinde artan bir `seq` veriliyor ve satır önce yazılıyor, sonra yayınlanıyor.** Worker satırları 250 ms'de bir ya da 100 satırda bir `build_logs`'a toplu yazıyor. Ancak yazma bittikten sonra aynı satırları `liman:build:<id>:logs` kanalına yayınlıyor. Yazma başarısız olursa satırlar yayınlanmıyor. Böylece ekranda görünüp sayfa yenilenince kaybolan bir satır olamıyor.
- **SSE ucu önce abone oluyor, sonra tabloyu okuyor.** Gelen mesajlar geçmiş gönderilene kadar tamponda bekliyor; tampon boşaltılırken zaten gönderilmiş `seq`'ler atlanıyor. Neden kayıp olmuyor:
  - Abonelikten önce yayınlanan bir satır, yazma yayından önce geldiği için tabloda vardır ve okumada gelir.
  - Abonelikten sonra yayınlanan satır tampona düşer.
  - İki yoldan da gelen satır `seq` ile ayıklanır.
  
  Sıra tersine çevrilseydi (önce oku, sonra abone ol), aradaki anda yayınlanan satırlar kaybolurdu.
- **Bütün yazmalar tek bir zincirden geçiyor.** Geçmiş, tampon ve canlı satırlar iç içe geçmiyor ve gönderilen son `seq` yalnızca artıyor. Canlı bir mesajda `seq` atlıyorsa (yayın kaybolmuş ya da Redis'e yeniden bağlanılmış olabilir) önce tablodan eksikler okunuyor.
- **Süreç başına tek Redis abone bağlantısı.** API'deki "hub", her build kanalına bir kez abone oluyor ve mesajları o build'in bütün istemcilerine dağıtıyor. Son istemci gidince abonelik kaldırılıyor. İstemci başına bağlantı açmak, birkaç sekmeyle Redis'in bağlantı sınırını zorlardı. Abonelik onaylanmışsa UNSUBSCRIBE hemen gönderiliyor; aynı bağlantıdaki komutlar sırayla işlendiği için ardından gelen yeni bir abonelik bozulmuyor. SUBSCRIBE henüz yoldaysa ve bu arada aynı build için yeni bir istemci geldiyse, UNSUBSCRIBE hiç gönderilmiyor; yoksa yeni istemcinin aboneliğini silerdi (inceleme bulgusu).
- **`end` mesajı ve yedek kapanış.** Worker build'in son durumu yazıldıktan ve son satırlar da yazılıp yayınlandıktan sonra `end` yayınlıyor; SSE ucu bunu görünce kalan satırları tablodan okuyup `end` olayını gönderiyor ve kapanıyor. Ancak bazı build'ler `end` almadan bitiyor:
  - API kuyruktaki build'i iptal ediyor.
  - Reaper build'i düşürüyor.
  - Yayın kayboluyor.
  
  Bu yüzden 15 saniyelik heartbeat aynı zamanda bir "yetişme" turu. Tablodan eksik satırlar okunuyor ve build durumuna bakılıyor. Build bitmişse ve bitişinin üzerinden 5 saniye geçmişse akış kapanıyor. 5 saniyelik pay gerekli, çünkü worker son durumu yazdıktan *sonra* son satırlarını gönderiyor; erken kapatmak onları kaçırırdı. Panelden iptal edilen kuyruktaki build için API `end`'i kendisi yayınlıyor.
- **Redis yoksa yoklama.** Abonelik açılamazsa akış kapanmıyor; tablo 2 saniyede bir okunuyor. Yayın yalnızca bir hızlandırıcı, doğruluk tablodan geliyor (ADR-0005'teki "gerçeğin kaynağı Postgres" ilkesiyle aynı).
- **Yavaş istemci belleği doldurmuyor.** `res.write` `false` dönerse soket boşalana kadar bekleniyor; 20.000 satırlık geçmiş sayfa sayfa (1000 satır) gönderiliyor. İstemci meşgulken (geçmiş okunurken ya da soket dolu) gelen canlı mesajlardan en fazla 10'u tutuluyor. Fazlası gelirse yalnızca "geride kaldı" bayrağı konuyor ve istemci boşalınca eksikler tablodan okunuyor; satırlar zaten orada. 30 saniye boyunca okumayan istemcinin bağlantısı kapatılıyor; tarayıcı yeniden bağlanıp `Last-Event-ID` ile devam ediyor.
- **Kapanış.** API kapanırken ayrı bir sinyal bütün akışları bitiriyor; buna Redis yokken yoklama yapan ve hub'a kayıtlı olmayan akışlar da dahil. Aksi halde `server.close()` build bitene kadar beklerdi. Kapanmakta olan hub'a gelen abonelik isteği yoklamaya düşmüyor, akışı bitiriyor.
- **Oturum her heartbeat'te kontrol ediliyor.** Oturum yalnızca bağlanırken kontrol edilseydi, çıkış yapan ya da oturumu silinen bir kullanıcının akışı build bitene kadar sürerdi. Her turda oturum satırının hâlâ var olduğuna ve süresinin dolmadığına bakılıyor; yoksa akış kapanıyor ve tarayıcının yeniden bağlanma isteği 401 alıyor. İzin listesi yalnızca yeniden başlatmayla değiştiği için ayrıca kontrol edilmiyor; yeniden başlatma zaten bütün akışları bitiriyor.
- **Kullanıcı başına en fazla 20 açık akış (süreç başına).** Fazlası 429 alıyor. Bir kişi için her açık build sayfası bir akış demek, 20 fazlasıyla yetiyor. Sınırın amacı, bir hesabın (ya da onun çerezini kullanan kardeş subdomain'deki bir sayfanın) sınırsız bağlantı açmasını engellemek. Sayaç süreç içinde tutuluyor; Faz 2'de birden çok API kopyası olursa sınır kopya başına geçerli olur.
- **Sıkıştırma yok.** API'de sıkıştırma ara katmanı yok. `Cache-Control: no-cache, no-transform` ve `X-Accel-Buffering: no` başlıkları aradaki bir vekil sunucunun akışı sıkıştırıp tamponlamasını engelliyor.
- **Maskeleme.** Worker, uygulamanın env değerlerini çözüp maskeleme listesine ekliyor. Bunun için worker artık `LIMAN_ENCRYPTION_KEY`'i alıyor; 1.5'te konteynere env vermek için zaten gerekecekti. Değerler builder'a ve git'e de veriliyor, böylece uzun bir satır kesilmeden önce maskeleniyor. Çıktı satırlara bölündüğü için çok satırlı bir değer (PEM anahtarı, JSON kimlik bilgisi) hiçbir satırda bütün olarak görünmez; bu yüzden böyle bir değerin 8 karakterden uzun her satırı da ayrıca maskeleniyor. Satır sonu olmayan bir çıktı zorla bölünürken en uzun sır kadar uç bir sonraki parçaya taşınıyor, böylece bölme noktasına denk gelen sır yine bütün görülüyor. Env değerleri çözülemiyorsa (anahtar değişmiş olabilir) build `failed (cloning)` oluyor; deploy da zaten başarısız olurdu. Env okunurken başka bir hata olursa (DB kopması) build aynı anda iç hata mesajıyla düşüyor, reaper'ı beklemiyor.
- **Worker logunda build çıktısı yok.** `build_logs`'a yazma başarısız olursa Drizzle'ın hata mesajı sorgu parametrelerini, yani satırların kendisini içeriyor. Worker bu tür hatalarda yalnızca Postgres hata kodunu ve adları logluyor (`errorFields`, API'deki `safeError` ile aynı kural; ikisi de `@liman/db`'de).
- **Bölüm 11'den bilinçli sapma: webhook sırrı worker'a verilmiyor.** Bölüm 11 maskelenecek sırlar arasında webhook sırrını da sayıyor. Ancak bu sır hiçbir build sürecine girmiyor, yalnızca API'de duruyor; dolayısıyla build loguna sızamaz. Worker'a vermek sızma yüzeyini büyütür ve 1.3'teki en az yetki kararını bozardı (compose'da worker'a yalnızca kullandığı değişkenler geçiyor).
- **Panelde satırlar toplu ekleniyor.** EventSource'tan gelen satırlar 50 ms'lik paketlerle listeye ekleniyor. Satır başına render, 20.000 satırlık bir geçmişte sayfayı kilitlerdi.

## Elenen alternatifler

- **WebSocket:** Çift yönlü kanal burada gereksiz. Yeniden bağlanma ve "kaldığın yerden devam" elle yazılmak zorunda kalırdı; ayrıca protokol yükseltmesi, Origin denetimi ve Traefik ayarı ek iş demekti. Faz 4'te Cloudflare gibi bir vekilin arkasında da SSE düz HTTP olarak çalışıyor.
- **Yalnızca yoklama (panel her saniye `GET /logs?after_seq=` çağırır):** Basit ve doğru, ama her açık sekme sürekli DB sorgusu demek ve satırlar en az bir saniye gecikiyor. Yoklama yalnızca Redis yokken yedek olarak kaldı.
- **Redis Streams (`XADD`/`XREAD`), satırların kalıcı kaynağı olarak:** Kimlik ve "kaldığın yerden oku" hazır gelirdi, ama loglar o zaman iki yerde tutulurdu ve Redis'in belleği büyürdü. Postgres zaten kalıcı kayıt; Pub/Sub burada yalnızca bir uyandırma kanalı.
- **İstemci başına Redis aboneliği:** Kodu basitleştirirdi, ama bağlantı sayısı açık sekme sayısıyla büyürdü (Bölüm 11, adım 8).
- **Önce yayınla, sonra yaz:** Daha düşük gecikme sağlardı, ama yazma başarısız olursa ekranda görünen satır yenilemede kaybolurdu ve "abone ol → oku" sırası kayıpsızlığı garanti edemezdi.

## Sonuçlar

- Testler:
  - `writer.test.ts`: numaralama, toplu yazma, "yayın anında satır tabloda", 20.000 satır sınırı, maskeleme, NUL temizliği, `end`.
  - `run-build.test.ts`: pipeline'ın logu, env maskeleme, çözülemeyen env.
  - `builds.test.ts`:
    - 4 istemcinin 400 satırı yazılırken farklı anlarda bağlanıp her birinin 1–400'ü eksiksiz ve tekrarsız alması
    - Hem tabloda hem tamponda olan satırın bir kez gönderilmesi
    - `Last-Event-ID` ve `after_seq` ile devam
    - `end` gelmeden biten build'in kapanması
    - Tek abonelik
    - Redis yokken yoklama
    - Kapanışta akışların bitmesi (yoklama yapanlar dahil)
    - Kuyruk taşınca satır kaybolmaması
    - Hub'da ayrılıp hemen geri gelen istemcinin mesaj alması
    - Senaryo 5: API `queued` okuduktan sonra worker'ın claim etmesi
    - int4 dışı `after_seq` ve bozuk `Last-Event-ID` için 400
  - `lines.test.ts`: çok satırlı değerler ve uzun sırrın zorla bölmede bütün kalması.
- `seq` ayıklaması geçici olarak kapatıldığında iki SSE testi kırılıyor.
- API kapanırken bütün akışlar bitiyor; tarayıcılar yeniden bağlanıyor ve `Last-Event-ID` ile devam ediyor.
- **Kırılgan noktalar:**
  - Worker'ın DB'ye yazamadığı satırlar kalıcı olarak kayboluyor (yalnızca hata kodu loglanıyor). `seq`'te boşluk kalıyor ve o build'in her canlı mesajı tabloya fazladan bir okuma yaptırıyor.
  - 5 saniyelik pay bir tahmin. Worker son durumu yazdıktan sonra 5 saniyeden uzun takılırsa son satırlar akışa girmez; sayfa yenilenince tablodan gelir.
  - Oturumun bitmesi akışı ancak bir sonraki heartbeat'te (en geç 15 sn sonra) kesiyor.
  - Çok satırlı bir değerin 8 karakterden kısa satırları ayrı maskelenmiyor; çok genel parçaları (`{`, `}`) maskelemek bütün logu yıldızlardı.
  - Yazma zaman aşımı yalnızca soket dolduğunda devreye giriyor.
  - Akış sınırı süreç başına; birden çok API kopyasında toplam sınır kopya sayısıyla çarpılır.
  - `EventSource` 401/404 cevabında yeniden denemiyor; panel bunu "Disconnected" olarak gösteriyor, ayrıntıyı vermiyor.
