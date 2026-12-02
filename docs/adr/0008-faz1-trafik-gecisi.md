# 0008 — Faz 1 trafik geçişi: Traefik file provider (Docker label'ları neden yetmedi)

- Durum: Kabul edildi
- Tarih: 2026-12-02
- Faz: 1

## Bağlam

1.5'te bir build'in imajı konteyner olarak çalışacak ve `<sub>.localhost` adresinden yayına çıkacak. Bitti tanımının en önemli maddesi şu: sağlık kontrolünden geçemeyen bir sürüm trafiği hiç almamalı, eski sürüm çalışmaya devam etmeli. Bunun için trafiğin yeni konteynere hangi anda geçtiğini **worker belirlemeli** ve geçiş geri alınabilir olmalı. Faz 1'de Traefik zaten tek giriş noktası (Bölüm 5). Ortam Docker Desktop, worker host'un Docker daemon'ına socket üzerinden erişiyor (ADR-0006).

## Karar

- **Rota Traefik'in file provider'ıyla yazılıyor.** Her uygulamanın dinamik dizinde tek bir dosyası var (`app-<appId>.yml`). Dosyada bir router (`Host` kuralı) ve arkasında tek bir upstream bulunuyor. Deploy dosyayı yeni konteyneri gösterecek şekilde değiştiriyor. Dosya geçici bir adla aynı dizine yazılıyor, sonra `rename` ile yerine konuyor. `rename` aynı dosya sisteminde atomik olduğu için Traefik yarım dosya okumuyor. Geçici adın sonu `.yml` olmadığından provider onu görmüyor. Değerler JSON string olarak yazılıyor; JSON aynı zamanda geçerli YAML, bu yüzden hiçbir değer alanından taşamıyor.
- **Geçiş sırası iki aşamalı:**
  1. Yeni konteyner `restart: no` ile başlıyor.
  2. Worker sağlık kontrolünü kendisi yapıyor: 2 saniyede bir istek, art arda 3 yanıt 200–399 aralığında olmalı, süre 60 saniye, yönlendirme izlenmiyor.
  3. Sağlıklıysa politika `unless-stopped` yapılıyor.
  4. Rota dosyası yazılıyor. Worker, Traefik API'sinden (`/api/http/services/app-<id>@file`) yeni upstream'in yüklendiğini 200 ms aralıklarla, en fazla 10 saniye kontrol ediyor. Sabit bir bekleme yoğun host'ta kısa, boş host'ta gereksiz uzun olurdu.
  5. DB transaction'ı yapılıyor (`active`/`superseded`/`succeeded`, ADR-0004).
  6. **Ancak bundan sonra** eski konteynere SIGTERM gidiyor (25 sn), ardından kaldırılıyor.

  DB kaydı alınamazsa (eskime ya da kilit) önceki rota dosyası geri yazılıyor ve yeni konteyner siliniyor. Böylece "trafik yeni sürümde ama DB eskisini aktif sanıyor" durumu kalmıyor. Geri alma yolunun üç ayrıntısı inceleme bulgusu:
  - **Önce eski rota, sonra konteyner.** Geri yazılan rotanın Traefik'e yüklendiği API'den (en fazla 10 sn) bekleniyor; yeni konteyner ancak ondan sonra siliniyor. Önceden arada Traefik silinmiş konteynere istek gönderip 502 alıyordu.
  - **Belirsiz commit.** Son transaction hata verirse deployment satırı yeniden okunuyor. COMMIT sunucuda geçmiş ama cevabı kaybolmuşsa satır `active` görünür; o zaman geri alma yapılmıyor, deploy başarılı sayılıyor. Satır da okunamıyorsa hiçbir şeye dokunulmuyor: iki sürüm de sağlıklı, eski sürüm hâlâ çalışıyor. Sonraki deploy ya da açılış reconcile'ı durumu DB'ye eşitliyor.
  - **Kilit kopması.** Kilidin bağlantısı koparsa (Postgres yeniden başladı) kilit gitmiş demektir; başka bir worker onu almış olabilir. Kayıttan önce bu kontrol ediliyor ve kopmuşsa deploy geri alınıp `failed` oluyor.
- **Önce `restart: no`.** Konteyner baştan `unless-stopped` ile açılsaydı, açılışta çöken bir uygulama sürekli yeniden başlardı. Çıkış kodu kaybolur ve "erken çıkış" yakalanamazdı. Bu sorun gerçek daemon testinde ortaya çıktı.
- **Docker'a CLI değil Engine API ile gidiliyor.** İstekler socket üzerinden yapılıyor ve env JSON gövdesinde taşınıyor. Böylece değerler komut satırına (`ps`'te görünür) ya da CLI'nin kendi ortamına (`DOCKER_HOST`, `PATH` gibi bir anahtar CLI'nin davranışını değiştirirdi) girmiyor. Çok satırlı değerler de çalışıyor; bunu `--env-file` taşıyamaz.
- **Konteyner adı ve DNS takma adı ayrı.** Konteyner adı ROADMAP'teki gibi `liman-app-<appId>-<deploymentId>`. Ancak 83 karakterle bir DNS etiketinin sınırını (63) aşıyor ve musl gibi çözücüler bu adı reddediyor. Bu yüzden sağlık kontrolü ve Traefik `liman-apps` ağındaki kısa takma adı kullanıyor: `d-<deploymentId>` (38 karakter).
- **Dinamik dizin bir named volume (`traefik-dynamic`).** Worker volume'a yazıyor, Traefik salt okunur bağlıyor. Docker Desktop'ta bind mount üzerinden dosya izleme güvenilir değil, ayrıca rota dosyaları repoya ait değil. Volume'un sahibi imajdaki `/traefik/dynamic` dizininden geliyor (`node`), böylece worker root olmadan yazabiliyor.
- **Traefik API'si yalnızca `liman-internal`'dan erişilebilir.**
  - `api.insecure` kaldırıldı. API ve panel `traefik` entrypoint'inde (`:8080`), `ipAllowList` ile yalnızca `liman-internal`'daki konteynerlere açık. Alt ağ `10.89.0.0/24` sabit; konteynerler üst yarıdan (`10.89.0.128/25`) adres alıyor ve allow list yalnızca bu yarıyı kapsıyor. Böylece Linux'ta host'un kendi bağlantılarının geldiği ağ geçidi (`10.89.0.1`) listenin dışında kalıyor (güvenlik denetimi). Traefik `liman-apps`'te de olduğu için kullanıcı uygulamaları onu görüyor, ama API'den 403 alıyor ve başka uygulamaların rotalarını okuyamıyor.
  - Worker iki ağda birden olduğu için `traefik` adı `liman-apps` adresine çözülüyordu. İstekler oradan çıkınca allow list onları da reddediyordu (gerçek stack'te bulundu). Traefik'e yalnızca `liman-internal`'da geçerli bir takma ad verildi (`traefik-internal`); worker API'ye bu adla gidiyor.
  - Host'tan gelen istekler bu alt ağdan gelmediği için `127.0.0.1:8080` yayını kaldırıldı.
- **Traefik'in Docker provider'ı kullanıcı konteynerlerini görmüyor (1.5 güvenlik denetimi, gerçek stack'te doğrulandı).** Docker, imajdaki `LABEL`'ları konteynere taşıyor. `traefik.enable=true` ve kendi `Host` kuralını taşıyan bir imaj, çalışmaya başlar başlamaz (sağlık kontrolü sürerken bile) `:80`'de rota alıyordu. Kural `liman.localhost` olsaydı panelin trafiği ve oturum çerezleri saldırgana giderdi; `api@internal` servisine bağlanan bir router da allow list'i atlardı. İki katmanlı kapatıldı, her biri tek başına yetiyor (ikisi de ayrı ayrı denendi):
  - Worker konteyneri `traefik.enable=false` ile oluşturuyor. Create'te verilen label imajdakini ezer.
  - Docker provider'ın `constraints`'i yalnızca `liman` compose projesindeki ve `liman.app-id` taşımayan konteynerleri kabul ediyor. `liman.app-id`'yi worker koyduğu için imaj onu kaldıramaz.

  İmajı `com.docker.compose.project=liman` diyen ve hiçbir Liman label'ı taşımayan bir konteyner hâlâ rota alabilir. Ama böyle bir konteyneri yalnızca socket'e erişen biri, yani zaten host'ta root olan biri başlatabilir; kullanıcı imajları her zaman worker üzerinden çalışıyor.
- **Benzer adlı başlıklar atılıyor.** İki entrypoint'te `aliasHeadersStrategy: delete`. Böylece `X_Forwarded_For` gibi bir başlık arka uca gitmiyor; CGI/WSGI/PHP tabanlı bir kullanıcı uygulaması onu gerçek `X-Forwarded-For` sanabilirdi. `reject` elendi: `X_Request_Id` gibi meşru bir başlık gönderen istemciler 400 alırdı.
- **Açılışta reconcile.** Worker açılırken DB'deki `active` deployment'ları konteyner ve rota dosyalarıyla karşılaştırıyor. Eksik olanı yeniden başlatıyor, hiçbir deployment'a ait olmayanı kaldırıyor.

## Elenen alternatifler

- **Docker label'ları (Traefik'in Docker provider'ı):**
  - Rota konteyner başlar başlamaz yayına girer. Sağlık kontrolünden önce trafiği almasın diye Traefik'in kendi health check'ine güvenmek gerekirdi; o zaman geçişin anını worker değil Traefik belirlerdi.
  - Aynı `Host` kuralına sahip iki konteyner (eski ve yeni) bir süre birlikte trafik alırdı.
  - Geri alma "label'ı değiştir" olamazdı, çünkü label'lar konteyner oluşturulduktan sonra değiştirilemiyor.
  - Bunun yerine konteyneri label'sız başlatıp sağlıklı olunca label'lı bir kopyasını açmak, aynı işi iki konteynerle yapmak olurdu.
- **Traefik'in HTTP provider'ı (worker'ın sunduğu bir uç):** Worker'ın sürekli ayakta durması gerekirdi. Worker yeniden başlarken Traefik rotaları kaybederdi. Dosya ise diskte kalıyor.
- **Sabit bir süre bekleyip geçmek:** ROADMAP "kısa bir süre bekle" diyor. API'den yükleme kontrolü hem daha hızlı hem daha kesin.
- **Traefik API'sine host üzerinden, bir kimlik doğrulama ara katmanıyla erişmek:** Bir parola daha saklamak gerekirdi. Ağ ayrımı yeterli ve Faz 2'de NetworkPolicy'ye doğrudan karşılık geliyor.
- **Traefik'e sabit IP vermek:** Takma adla aynı sonucu verir ama compose'da kırılgan, alt ağ değişirse iki yeri güncellemek gerekir.

## Sonuçlar

- Trafik ancak sağlık kontrolü, rota yüklemesi ve DB kaydı tamamlandıktan sonra eski sürümden çekiliyor. Herhangi bir adım başarısız olursa eski sürüm hiç durmamış oluyor.
- Testler:
  - `docker.test.ts`: gerçek daemon testi. CI'da (Linux) koşuyor; Windows'ta bir Linux konteyneri içinde elle çalıştırıldı.
  - `traefik.test.ts`: atomik yazma, rota bekleme.
  - `health.test.ts`: art arda 3 başarı, yönlendirme, host doğrulaması.
  - `run-build`/`run-deployment` testleri: geri alma ve DB kaydı.
- Kırılgan noktalar:
  - Rota yüklemesi Traefik API'sine bağlı. API erişilemezse deploy "Traefik did not load the new route in time" hatasıyla düşüyor ve eski sürüm kalıyor; güvenli taraf bu.
  - `liman-internal` alt ağı (`10.89.0.0/24`) host'taki başka bir ağla çakışırsa compose kalkmaz; alt ağ değişirse `ip_range` ve allow list de güncellenmeli.
  - Faz 2'de bu ADR'nin yerini Kubernetes Service/Ingress alacak (ADR-0010). İki aşamalı geçişin mantığı (önce sağlık, sonra trafik, en son eskiyi durdur) readiness probe ve rollout ile aynı.
