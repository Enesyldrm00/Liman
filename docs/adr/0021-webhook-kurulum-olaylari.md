# 0021 — Webhook: kurulum olayları ve kaldırılan kurulumdaki uygulamalar

- Durum: Kabul edildi
- Tarih: 2026-11-27
- Faz: 1

## Bağlam

1.2'de GitHub webhook'ları geliyor. Push olayları build açıyor; `installation` olayları ise kurulum satırlarını (`github_installations`) güncel tutmak için kullanılabilir. 0.8'e kadar kurulum bilgisi yalnızca giriş anında, kullanıcının kendi token'ıyla `GET /user/installations` çağrılarak yazılıyordu (ADR-0002). Bu yüzden App askıya alınır ya da kaldırılırsa Liman bunu bir sonraki girişe kadar öğrenmiyordu.

İki soru açıktı:

1. Webhook'la gelen bir kurulum olayına ne kadar güvenilir? İmzası doğrulanmış bir teslimat GitHub'dan gelmiştir. Ama yeni bir kurulumun hangi Liman kullanıcısına ait olduğunu söylemez: `sender`, App'i kuran GitHub hesabıdır, bir organizasyon kurulumunda bu kişinin o organizasyonda hangi yetkiye sahip olduğu payload'dan anlaşılmaz.
2. GitHub'da kaldırılan bir kurulumun uygulamaları ne olacak? `apps.installation_ref` RESTRICT olduğu için uygulaması olan kurulum satırı silinemez; ADR-0018 bu kararı 1.2'ye bırakmıştı.

## Karar

- **Webhook yeni kurulum satırı açmaz.** `installation.created` (ve tanınmayan her eylem) 202 ile yok sayılır. Satırlar hâlâ yalnızca girişteki senkrondan gelir. App kurulduktan sonra GitHub tarayıcıyı Setup URL'ye yolluyor, o da girişten geçiriyor (ADR-0002); yani yeni kurulum birkaç saniye içinde zaten senkronlanıyor.
- **Var olan satırlar webhook'la güncellenir:**
  - `suspend` → `suspended_at`, payload'daki zaman (yoksa şimdi).
  - `unsuspend` → `suspended_at = null`.
  - `deleted` → satır uygulaması yoksa silinir.
- **Uygulaması olan kurulum kaldırılırsa satır silinmez, kullanılmaz olarak işaretlenir** (`suspended_at` doldurulur, zaten doluysa korunur). Uygulamalar silinmez ve çalışmaya devam eder. API ve panel askıdaki kurulumu zaten 409 ile reddediyor; yeni uygulama açılamaz, dal değiştirilemez. GitHub bu kurulum için push göndermediği ve token vermediği için yeni build de olmaz.
- Kilit sırası girişteki senkronla aynı: önce kurulum satırı `FOR UPDATE` ile kilitlenir, silme ayrı bir sorgu olarak yeni anlık görüntüyle çalışır. Böylece aynı anda oluşturulan bir uygulama, `NOT EXISTS` kontrolünü atlatıp RESTRICT hatasına yol açamaz (1.1 notu).
- Her uygulanan olay `webhook_deliveries`'e aynı transaction'da yazılır; aynı delivery ikinci kez gelirse hiçbir şey yapılmaz.
- **Olay adı imzalı değil.** `X-GitHub-Event` ve `X-GitHub-Delivery` imzanın kapsamında değil; yalnızca gövde imzalı. Başka bir olayın imzalı gövdesi `installation` etiketiyle yeniden gönderilebilir. Bu yüzden kurulum şeması olaya özgü alanları (`installation.app_id`, `installation.account`, `sender`) zorunlu tutuyor ve `app_id` Liman'ın App'ine eşit değilse olay yok sayılıyor. Push payload'ındaki `installation` yalnızca `{ id }` taşıdığı için bu kontrolden geçemiyor.

## Elenen alternatifler

- **Kaldırılan kurulumun uygulamalarını silmek** (`deleting` + `cleanup-app`): veri modeli açısından en tutarlısı. Ama App'i GitHub'da yanlışlıkla kaldırmak ya da yeniden kurmak bütün siteleri kapatırdı; geri dönüşü olmayan bir işlemi dış bir olaya bağlamak riskli.
- **Ayrı bir `removed_at` alanı:** "askıda" ile "kaldırıldı"yı ayırırdı ve panel daha doğru bir mesaj gösterebilirdi. Bir migration ve her kontrolde iki alan demek. Davranış iki durumda da aynı (kurulum kullanılamaz), bu yüzden şimdilik gerekmiyor.
- **`installation.created` ile satır açmak, sahibini `sender.id` ile eşlemek:** Bir organizasyon kurulumunda `sender`'ın orada yetkisi olup olmadığını göstermez. ADR-0002'nin kuralı (satırlar yalnızca kullanıcının kendi listesinden) bozulurdu.
- **Kurulum olaylarını tamamen yok saymak:** Askıya alma ve kaldırma yine bir sonraki girişe kadar görünmezdi. Uçlar o arada 404/409/502 dönerdi; güncellemek ucuz.

## Sonuçlar

- Askıya alma ve kaldırma birkaç saniye içinde Liman'a yansıyor; bir sonraki girişi beklemek gerekmiyor.
- **Kabul edilen sınırlama:** Kaldırılıp yeniden kurulan App yeni bir kurulum kimliği alır. Eski satıra bağlı uygulamalar kendiliğinden yeni kuruluma geçmez; push'ları eşleşmez. Kullanıcı uygulamayı silip yeniden oluşturmalıdır. "Kurulumu değiştir" özelliği istenirse ayrı bir karar olur.
- Panel kaldırılmış kurulumu "suspended on GitHub" diye gösteriyor; tam doğru bir mesaj değil.
- **Kabul edilen risk:** Delivery kimliği imzalı olmadığı için eski ve imzalı bir `suspend` gövdesi, kurulum geri açıldıktan sonra yeni bir kimlikle tekrar gönderilebilir. Liman kurulumu yeniden askıda sanır ve bir sonraki girişe ya da gerçek bir `unsuspend`'e kadar yeni uygulama açılamaz. Etki erişilebilirlikle sınırlı ve kaynak pratikte yalnızca geliştirmedeki smee kanalı; üretimde GitHub doğrudan API'ye gönderiyor.
- `webhook_deliveries` yalnızca bir şey yapan teslimatları tutuyor (eşleşen push, uygulanan kurulum olayı). Yok sayılan teslimat kaydedilmiyor, bu yüzden tablo küçük kalıyor; 7 günlük temizlik Faz 3'te.
- Testler: askıya alma ve geri alma, uygulamasız kurulumun silinmesi, uygulamalı kurulumun işaretlenip uygulamaların `active` kalması, `created`'ın satır açmaması, bilinmeyen kurulum, aynı delivery'nin bir kez uygulanması (`apps/api/src/webhooks/webhook.test.ts`).
