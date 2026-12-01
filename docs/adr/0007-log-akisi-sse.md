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
- **Süreç başına tek Redis abone bağlantısı.** API'deki "hub", her build kanalına bir kez abone oluyor ve mesajları o build'in bütün istemcilerine dağıtıyor. Son istemci gidince abonelik kaldırılıyor. İstemci başına bağlantı açmak, birkaç sekmeyle Redis'in bağlantı sınırını zorlardı. Aynı bağlantıdaki komutlar sırayla işlendiği için, bir aboneliği kaldırma isteğinin hemen ardından gelen yeni abonelik bozulmuyor.
- **`end` mesajı ve yedek kapanış.** Worker build'in son durumu yazıldıktan ve son satırlar da yazılıp yayınlandıktan sonra `end` yayınlıyor; SSE ucu bunu görünce kalan satırları tablodan okuyup `end` olayını gönderiyor ve kapanıyor. Ancak bazı build'ler `end` almadan bitiyor:
  - API kuyruktaki build'i iptal ediyor.
  - Reaper build'i düşürüyor.
  - Yayın kayboluyor.
  
  Bu yüzden 15 saniyelik heartbeat aynı zamanda bir "yetişme" turu. Tablodan eksik satırlar okunuyor ve build durumuna bakılıyor. Build bitmişse ve bitişinin üzerinden 5 saniye geçmişse akış kapanıyor. 5 saniyelik pay gerekli, çünkü worker son durumu yazdıktan *sonra* son satırlarını gönderiyor; erken kapatmak onları kaçırırdı. Panelden iptal edilen kuyruktaki build için API `end`'i kendisi yayınlıyor.
- **Redis yoksa yoklama.** Abonelik açılamazsa akış kapanmıyor; tablo 2 saniyede bir okunuyor. Yayın yalnızca bir hızlandırıcı, doğruluk tablodan geliyor (ADR-0005'teki "gerçeğin kaynağı Postgres" ilkesiyle aynı).
- **Yavaş istemci belleği doldurmuyor.** `res.write` `false` dönerse soket boşalana kadar bekleniyor; 20.000 satırlık geçmiş sayfa sayfa (1000 satır) gönderiliyor.
- **Sıkıştırma yok.** API'de sıkıştırma ara katmanı yok. `Cache-Control: no-cache, no-transform` ve `X-Accel-Buffering: no` başlıkları aradaki bir vekil sunucunun akışı sıkıştırıp tamponlamasını engelliyor.
- **Maskeleme.** Worker, uygulamanın env değerlerini çözüp maskeleme listesine ekliyor. Bunun için worker artık `LIMAN_ENCRYPTION_KEY`'i alıyor; 1.5'te konteynere env vermek için zaten gerekecekti. Değerler builder'a da veriliyor, böylece uzun bir satır kesilmeden önce maskeleniyor. Env değerleri çözülemiyorsa (anahtar değişmiş olabilir) build `failed (cloning)` oluyor; deploy da zaten başarısız olurdu.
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
    - Kapanışta akışların bitmesi
- `seq` ayıklaması geçici olarak kapatıldığında iki SSE testi kırılıyor.
- API kapanırken hub bütün akışları bitiriyor; tarayıcılar yeniden bağlanıyor ve `Last-Event-ID` ile devam ediyor.
- **Kırılgan noktalar:**
  - Worker'ın DB'ye yazamadığı satırlar kalıcı olarak kayboluyor (bir uyarı loglanıyor). `seq`'te boşluk kalıyor ve o build'in her canlı mesajı tabloya fazladan bir okuma yaptırıyor.
  - 5 saniyelik pay bir tahmin. Worker son durumu yazdıktan sonra 5 saniyeden uzun takılırsa son satırlar akışa girmez; sayfa yenilenince tablodan gelir.
  - SSE bağlantısı açıkken oturum süresi dolarsa akış build bitene kadar sürüyor; yeniden bağlanma 401 alıyor ve panel "Disconnected" gösteriyor.
  - `EventSource` 401/404 cevabında yeniden denemiyor; panel bunu "Disconnected" olarak gösteriyor, ayrıntıyı vermiyor.
